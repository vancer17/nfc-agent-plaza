"""门店实时分析。按就绪事件订阅独立机位，单线程共享推理器，采集服务不受本进程生命周期影响。"""

import asyncio
import json
import logging
import math
import signal
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, aclosing, suppress
from pathlib import Path
from queue import Empty, SimpleQueue
from threading import Event, Lock
from types import FrameType

from camera_edge import (
    Budget,
    cpu_percent,
    cpu_ticks,
    operation_revision,
    p95,
    read_state,
    sample_frames,
    watch_directory,
)

from .analysis import LiveAnalysis, serve_analysis
from .calibration_receipt import CommitSignal
from .config import Channel, Plan
from .engine import Engine
from .frames import Sample, subscribed
from .guard import PlanGuard
from .inference import Detector
from .live import LiveHeat, serve_heat
from .store import Store

_LOG = logging.getLogger(__name__)


class _Slot:
    """每路至多一张待处理帧，游标和覆盖计数在本地更新，丢帧会在分析端另报。"""

    def __init__(self, channel: Channel, cursor: str) -> None:
        """用持久游标初始化取帧位置，不持有设备凭据。"""
        self.channel, self.cursor = channel, cursor
        self.lock = Lock()
        self.pending: Sample | None = None
        self.failure: str | None = None
        self.overwritten = 0
        self.enabled = True
        self.revision: str | None = None
        self.generation = 0
        self.since = 0.
        self.delivery_cursor: int | None = None  # 即使待处理帧已取走，也不能让旧交付切回旧采集代次。

    def set_analysis(self, enabled: bool, now: float, revision: str | None = None) -> bool:
        """切换时清掉在途样本。暂停只影响本机位，不改变 P0 采集和其他订阅者。"""
        with self.lock:
            changed = self.revision is not None and revision != self.revision
            self.revision = revision
            if self.enabled == enabled and not changed:
                return False
            self.generation += 1
            self.enabled, self.since = enabled, now
            self.pending, self.overwritten, self.failure = None, 0, None
            return True

    def offer(self, generation: int, item: Sample | str) -> bool:
        """只缓存当前授权的一张待处理帧，已通知过消费者时直接覆盖。

        :param generation: 建立订阅时的授权代次。
        :param item: 收到的实测帧或失败原因。
        :returns: 本次是否需要发出就绪通知。
        """
        with self.lock:
            if generation != self.generation or not self.enabled:
                return False
            if isinstance(item, Sample):
                epoch, _, seq = self.cursor.partition(".")
                if (item.channel != self.channel.key or item.utc < self.since
                        or (item.epoch == epoch and item.seq <= int(seq))
                        or (item.delivery_mono_ns is not None and self.delivery_cursor is not None
                            and item.delivery_mono_ns <= self.delivery_cursor)):
                    return False
            notify = self.pending is None and self.failure is None
            self.overwritten += int(self.pending is not None)
            if isinstance(item, str):
                self.failure, self.pending = item, None
            else:
                self.cursor, self.pending = item.cursor, item
                if item.delivery_mono_ns is not None:
                    self.delivery_cursor = item.delivery_mono_ns
            return notify

    def current(self, generation: int, epoch: str) -> bool:
        """校验在途结果，只允许同代次后续帧在等待期间进入覆盖槽。

        :param generation: 送检时的授权代次。
        :param epoch: 送检样本所属的 P0 采集代次。
        :returns: 推理期间未断流、换代或切换授权。
        """
        with self.lock:
            return (self.enabled and self.generation == generation and self.failure is None
                    and self.cursor.partition(".")[0] == epoch)

    async def receive(self, runtime: Path, ready: SimpleQueue["_Slot | str"], generation: int) -> None:
        """一次握手后等原画幅新帧，只有传输失效才按退避重新连接。

        :param runtime: 同账户 P0 运行目录。
        :param ready: 共享推理线程的就绪队列。
        :param generation: 本次订阅代次。
        :returns: 撤销或重订阅时由任务组回收。
        """
        c = self.channel
        delay = .1
        while generation == self.generation:
            try:
                async with aclosing(sample_frames(runtime, c.key, c.source, c.size, self.cursor, native=True)) as frames:
                    async for meta, data in frames:
                        item = subscribed(c, meta, data, time.monotonic_ns(), native=True)
                        if self.offer(generation, item):
                            ready.put(self)
                        del item, data
                        delay = .1
                reason = "unavailable"
            except OSError:
                reason = "unavailable"
            except (ValueError, OverflowError, TypeError):
                reason = "invalid"
            if self.offer(generation, reason):
                ready.put(self)
            await asyncio.sleep(delay)
            delay = min(2., delay * 2)

    def take(self) -> tuple[Sample | None, int, str | None]:
        """单写入者原子取走最新样本，绝不累积视频队列。"""
        with self.lock:
            item, skipped, failure = self.pending, self.overwritten, self.failure
            self.pending, self.overwritten, self.failure = None, 0, None
        return item, skipped, failure


def _sync_analysis(home: Path, slots: list[_Slot], engine: Engine, live: LiveHeat, now: float) -> None:
    """只读长期机位的独立操作状态。截断暂停边界，停机时间仍进入缺测分母。"""
    for slot in slots:
        key = slot.channel.key
        try:
            revision = operation_revision(home, key)
            active = read_state(home, key).analysis and revision == operation_revision(home, key)
        except OSError:
            revision, active = "", False
        live.set_analysis(key, active, math.ceil(now), revision)
        if engine.analysis:
            engine.analysis.set_analysis(key, active, revision)
        if slot.set_analysis(active, now, revision):
            # 明确的授权或策略修订变化是一条身份边界，不能按网络短缺测续轨。
            engine.streams[key].missing(now, "reset")


class _Subscriptions:
    """单独的 I/O 线程管理所有长连接，模型与 SQLite 始终留在原写入线程。"""

    def __init__(self, guard: PlanGuard, ready: SimpleQueue[_Slot | str]) -> None:
        """登记授权计划与跨线程通知队列。

        :param guard: 本轮计划及运行目录。
        :param ready: 每机位合并为一次通知。
        """
        self.guard, self.ready = guard, ready
        self.loop: asyncio.AbstractEventLoop | None = None
        self.started = Event()
        self.stop = asyncio.Event()
        self.group = asyncio.TaskGroup()
        self.tasks: dict[str, asyncio.Task[None]] = {}
        self.changed = Event()

    def configure(self, slot: _Slot) -> None:
        """仅在授权有变化时中止旧连接并重新登记，暂停时保持零连接。

        :param slot: 当前通道的最新授权。
        :returns: 无。
        """
        key = slot.channel.key
        if prior := self.tasks.pop(key, None):
            prior.cancel()
        if slot.enabled and not self.stop.is_set():
            self.tasks[key] = self.group.create_task(slot.receive(self.guard.runtime, self.ready, slot.generation))

    def notify(self) -> None:
        """将文件变更合并为一次授权复核。

        :returns: 无。
        """
        if not self.changed.is_set():
            self.changed.set()
            self.ready.put("policy")

    async def run(self) -> None:
        """先建立监听再读初值，关闭时取消阻塞读和退避等待。

        :returns: 所有读端完全退出后返回。
        """
        self.loop = asyncio.get_running_loop()
        self.started.set()
        try:
            with watch_directory(self.guard.path.parent, self.notify):
                async with self.group:
                    self.notify()
                    await self.stop.wait()
                    for task in self.tasks.values():
                        task.cancel()
        finally:
            self.ready.put("closed")


def serve(plan: Plan, store: Store, detector: Detector, config: Path, runtime: Path) -> dict[str, object]:
    """事件驱动的原画幅分析，到期、撤权或退出时释放订阅。

    :param plan: 已冻结的分析计划。
    :param store: 本次唯一的计量写入库。
    :param detector: 所有机位共享的检测器。
    :param config: 计划文件。
    :param runtime: 采集端运行目录。
    :returns: 最后一轮分析状态。
    """
    guard = PlanGuard(config, runtime, plan)
    shutdown_requested = Event()
    ready: SimpleQueue[_Slot | str] = SimpleQueue()

    def shutdown(signum: int, frame: FrameType | None) -> None:
        """唤醒写入线程完成最后事务。

        :param signum: 系统退出信号。
        :param frame: 被中断的调用栈。
        :returns: 无。
        """
        shutdown_requested.set()
        ready.put("stop")

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    result: dict[str, object] = {"state": "inactive"}
    while not shutdown_requested.is_set():
        with ThreadPoolExecutor(max_workers=1, thread_name_prefix="p0") as pool:
            inputs = _Subscriptions(guard, ready)
            worker = pool.submit(asyncio.run, inputs.run())
            inputs.started.wait()
            try:
                while time.time() < plan.start and not shutdown_requested.is_set():
                    try:
                        signal_name = ready.get(timeout=max(0., plan.start - time.time()))
                    except Empty:
                        break
                    if signal_name == "closed" or not guard.unchanged():
                        return {"state": "changed"}
                    inputs.changed.clear()
                if not shutdown_requested.is_set() and guard.active():
                    result = _session(inputs, store, detector, shutdown_requested)
            finally:
                if inputs.loop:
                    with suppress(RuntimeError):
                        inputs.loop.call_soon_threadsafe(inputs.stop.set)
                worker.result()
        if not guard.recovering():
            break
        _LOG.warning("检测到校时，停止推理并等待时间稳定后复核长期计划")
        while guard.recovering() and not shutdown_requested.wait(.25):
            if guard.resume():
                break
        ready = SimpleQueue()
    return result


def _session(inputs: _Subscriptions, store: Store, detector: Detector, shutdown_requested: Event) -> dict[str, object]:
    """按就绪通道驱动推理，仅在计量到期、资源采样和保留期截止时使用时钟。

    :param inputs: 本轮长连接管理器。
    :param store: 单写入仓储。
    :param detector: 共享推理器。
    :param shutdown_requested: 停机通知。
    :returns: 最终状态。
    """
    guard = inputs.guard
    plan, home, runtime = guard.plan, guard.path.parent, guard.runtime
    stop = Event()

    def allowed() -> bool:
        """取帧前与推理后均复核。

        :returns: 当前计划是否仍可用。
        """
        return not stop.is_set() and not shutdown_requested.is_set() and guard.active()

    def heat_observed(channel: str, version: str) -> None:
        """每个新环首次可读后唤醒标定，通知只表明应复查，不能代替实时快照。

        :param channel: 已封出有效片的机位。
        :param version: 该片所属标定版本。
        """
        # 每个环自行去重；短生命通知器不积累 epoch，也不会吞掉同版本换源后的通知。
        CommitSignal(store.path).notify(channel, version, {"@heat"})

    live = LiveHeat(plan, int(time.time()), home=home, on_observed=heat_observed)
    analysis = LiveAnalysis(plan, home=home)
    engine = Engine(plan, store, detector, live=live, analysis=analysis)
    slots = [_Slot(s.channel, s.meter.cursor) for s in engine.streams.values()]
    slots.sort(key=lambda slot: slot.channel.door is None)
    budget, ticks = Budget(), cpu_ticks()
    check = time.monotonic()
    next_metrics, next_expire = check + 60, check + 1
    next_cleanup = check if plan.retention_days is not None else math.inf
    last = time.time()
    generations: dict[_Slot, int] = {}
    _LOG.info("开始本机分析，通道数 %d，统一模型 %s", len(slots), detector.name)
    with ExitStack() as stack:
        stack.enter_context(serve_heat(runtime, live, allowed))
        stack.enter_context(serve_analysis(runtime, analysis, allowed))
        try:
            while allowed():
                now, tick = time.time(), time.monotonic()
                last = now
                if inputs.changed.is_set() or not generations:
                    inputs.changed.clear()
                    if plan.mode == "continuous":
                        _sync_analysis(home, slots, engine, live, now)
                    for slot in slots:
                        if generations.get(slot) != slot.generation and inputs.loop is not None:
                            generations[slot] = slot.generation
                            inputs.loop.call_soon_threadsafe(inputs.configure, slot)
                if plan.retention_days is not None and tick >= next_cleanup:
                    removed = store.prune_confirmed(int(now) - plan.retention_days * 86400)
                    next_cleanup = tick + (60 if removed else 3600)
                if tick >= next_expire:
                    engine.expire(now)
                    next_expire = tick + 1
                if tick >= next_metrics:
                    _LOG.info("检测与跟踪分钟汇总 %s", json.dumps(
                        {key: s.metrics for key, s in engine.streams.items()}, ensure_ascii=False))
                    if preview := analysis.take_metrics():
                        _LOG.info("预览观测分钟汇总 %s", json.dumps(preview, ensure_ascii=False))
                    for stream in engine.streams.values():
                        for name in stream.metrics:
                            stream.metrics[name] = 0
                    next_metrics = tick + 60
                if tick - check >= 5:
                    current = cpu_ticks()
                    cpu = cpu_percent(ticks, current)
                    age = max(p95(list(s.latency)) for s in engine.streams.values())
                    budget.update(cpu, age)
                    _LOG.info("本机概况 cpu_pct=%.1f level=%d age_p95_ms=%.2f", cpu, budget.level, age)
                    for stream in engine.streams.values():
                        stream.latency.clear()
                    ticks, check = current, tick
                due = min(next_cleanup, next_expire, next_metrics, check + 5) - time.monotonic()
                if plan.end is not None:
                    due = min(due, plan.end - time.time())
                try:
                    event = inputs.ready.get(timeout=max(0., due))
                except Empty:
                    continue
                if isinstance(event, str):
                    if event in ("closed", "stop"):
                        break
                    continue
                slot = event
                item, skipped, failure = slot.take()
                key = slot.channel.key
                stream = engine.streams[key]
                now = time.time()
                if failure:
                    stream.missing(min(item.utc, now) if item else now, failure)
                if item is None or item.utc < plan.start:
                    continue
                if not plan.active(item.utc):
                    stream.missing(now, "clock")
                    continue
                if abs(now - item.utc) > 1.1:
                    # 交付陈旧只撤销本次观测。真正的墙钟跳变由 PlanGuard 停稳整轮资源。
                    stream.missing(now, "late")
                    continue

                def authorized(current_slot: _Slot = slot, generation: int = slot.generation,
                               epoch: str = item.epoch, revision: str | None = slot.revision) -> bool:
                    """写入线程持有当前序号和 PTS，推理完成后重新核验采集与授权。

                    :param current_slot: 正在处理的机位。
                    :param generation: 送检时的授权代次。
                    :param epoch: 送检时的采集代次。
                    :param revision: 送检时的操作策略及来源修订。
                    :returns: 计划及机位授权是否仍有效。
                    """
                    try:
                        return (allowed() and current_slot.current(generation, epoch)
                                and (revision is None or revision == operation_revision(home, current_slot.channel.key)))
                    except OSError:
                        return False

                try:
                    engine.push(item, overwritten=skipped, allowed=authorized,
                                pause_link=bool(budget.level or budget.high),
                                overloaded=budget.level > int(slot.channel.door is not None))
                except PermissionError:
                    inputs.notify()
                finally:
                    del item
        finally:
            stop.set()
    if guard.recovering():
        for stream in engine.streams.values():
            stream.missing(last, "clock")
    engine.finish(math.ceil(last))
    return engine.status()
