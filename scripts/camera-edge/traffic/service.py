"""门店实时分析。通道独立轮询最新帧，单线程共享推理器，采集服务不受本进程生命周期影响。"""

import json
import logging
import math
import signal
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Event, Lock
from types import FrameType

from camera_edge.client import request
from camera_edge.operations import _revision, read_state
from camera_edge.policy import Budget, cpu_percent, cpu_ticks, p95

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

    def set_analysis(self, enabled: bool, now: float, revision: str | None = None) -> bool:
        """切换时清掉在途样本。暂停只影响本机位，不改变 P0 采集和其他轮询器。"""
        with self.lock:
            changed = self.revision is not None and revision != self.revision
            self.revision = revision
            if self.enabled == enabled and not changed:
                return False
            self.generation += 1
            self.enabled, self.since = enabled, now
            self.pending, self.overwritten, self.failure = None, 0, None
            return True

    def poll(self, runtime: Path, stop: Event, allowed: Callable[[], bool]) -> None:
        """可用的零检测由模型给出，重复查询不得替代检测。"""
        while allowed():
            with self.lock:
                generation, enabled = self.generation, self.enabled
            if not enabled:
                stop.wait(.2)
                continue
            item: Sample | str | None = None
            try:
                meta, data = request(runtime, self.channel.key, self.cursor)
                if meta.get("ok") is True:
                    item = subscribed(self.channel, meta, data, time.monotonic_ns())
                elif meta.get("reason") != "unchanged":
                    item = "unavailable"
            except OSError:
                item = "unavailable"
            except (ValueError, OverflowError, TypeError):
                item = "invalid"
            if item is not None:
                with self.lock:
                    if generation != self.generation:
                        continue
                    self.overwritten += int(self.pending is not None)
                    if isinstance(item, str):
                        self.failure = item
                        self.pending = None
                    elif item.utc >= self.since:
                        self.cursor = item.cursor
                        self.pending = item
            stop.wait(.2 if isinstance(item, str) else .4 / self.channel.fps)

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
            revision = _revision(home, key)
            active = read_state(home, key).analysis and revision == _revision(home, key)
        except OSError:
            revision, active = "", False
        live.set_analysis(key, active, math.ceil(now), revision)
        if slot.set_analysis(active, now, revision):
            engine.streams[key].missing(now, "unavailable")


def serve(plan: Plan, store: Store, detector: Detector, config: Path, runtime: Path) -> dict[str, object]:
    """仅在获准时段工作。变更文件、过期或停机均释放在途帧，不自动续期。"""
    guard = PlanGuard(config, runtime, plan)
    shutdown_requested = Event()

    def shutdown(signum: int, frame: FrameType | None) -> None:
        """信号只通知主循环退出，由当前写入者结束事务。"""
        shutdown_requested.set()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    while time.time() < plan.start and not shutdown_requested.wait(min(1., max(0., plan.start - time.time()))):
        if not guard.unchanged():
            return {"state": "changed"}
    result: dict[str, object] = {"state": "inactive"}
    while not shutdown_requested.is_set() and guard.active():
        result = _session(guard, store, detector, shutdown_requested)
        if not guard.recovering():
            break
        _LOG.warning("检测到校时，停止推理并等待时间稳定后复核长期计划")
        while guard.recovering() and not shutdown_requested.wait(.25):
            if guard.resume():
                break
    return result


def _session(guard: PlanGuard, store: Store, detector: Detector, shutdown_requested: Event) -> dict[str, object]:
    """一轮连续时钟观测，恢复时重新建立跟踪器和热度环，仅复用已提交的匿名统计与游标。"""
    plan, config, runtime = guard.plan, guard.path, guard.runtime
    stop = Event()

    def allowed() -> bool:
        """取帧前与推理后均校验，撤销时不能继续使用缓存在内存中的旧授权。"""
        return not stop.is_set() and not shutdown_requested.is_set() and guard.active()

    live = LiveHeat(plan, int(time.time()), home=config.parent)
    engine = Engine(plan, store, detector, live=live)
    slots = [_Slot(s.channel, s.meter.cursor) for s in engine.streams.values()]
    slots.sort(key=lambda slot: slot.channel.door is None)
    budget, ticks = Budget(), cpu_ticks()
    check = time.monotonic()
    _LOG.info("开始本机分析，通道数 %d", len(slots))
    last = time.time()
    if plan.mode == "continuous":
        _sync_analysis(config.parent, slots, engine, live, last)
    next_policy, next_cleanup = check + 1, check
    with serve_heat(runtime, live, allowed), ThreadPoolExecutor(max_workers=len(slots)) as pool:
        futures = [pool.submit(slot.poll, runtime, stop, allowed) for slot in slots]
        try:
            while not stop.wait(.01) and allowed():
                now = time.time()
                if not allowed():
                    break
                last = now
                tick = time.monotonic()
                if plan.mode == "continuous" and tick >= next_policy:
                    _sync_analysis(config.parent, slots, engine, live, now)
                    next_policy = tick + 1
                if plan.retention_days is not None and tick >= next_cleanup:
                    removed = store.prune_confirmed(int(now) - plan.retention_days * 86400)
                    next_cleanup = tick + (60 if removed else 3600)
                engine.expire(now)
                for slot, future in zip(slots, futures, strict=True):
                    if future.done():
                        future.result()
                    item, skipped, failure = slot.take()
                    stream = engine.streams[slot.channel.key]
                    if failure:
                        stream.missing(min(item.utc, now) if item else now, failure)
                    if item is None or item.utc < plan.start:
                        continue
                    if not plan.active(item.utc) or abs(time.time() - item.utc) > 1.1:
                        stream.missing(now, "clock")
                    else:
                        if not allowed():
                            break
                        engine.push(item, overwritten=skipped, allowed=allowed,
                                    pause_link=bool(budget.level or budget.high),
                                    overloaded=budget.level > int(slot.channel.door is not None))
                if time.monotonic() - check >= 5:
                    current = cpu_ticks()
                    cpu = cpu_percent(ticks, current)
                    age = max(p95(list(s.latency)) for s in engine.streams.values())
                    budget.update(cpu, age)
                    _LOG.info("本机概况 %s", json.dumps(dict(engine.status(), cpu_pct=round(cpu, 1),
                                                        level=budget.level), ensure_ascii=False))
                    for stream in engine.streams.values():
                        stream.latency.clear()
                    ticks, check = current, time.monotonic()
        except PermissionError:
            _LOG.info("本轮分析到期或已撤销")
        finally:
            stop.set()
    if guard.recovering():
        for stream in engine.streams.values():
            stream.missing(last, "clock")
    engine.finish(math.ceil(last))
    return engine.status()
