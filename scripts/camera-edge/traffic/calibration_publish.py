"""单镜标定受控发布。独立于将被切换的监控桥，通过私有日志恢复整计划维护窗口。
唯一服务动作是停止和恢复已在运行的普通监控桥与 P1，绝不修改 P0、录像、分析开关和互联授权。
"""

import asyncio
import json
import logging
import sqlite3
import subprocess
import time
from collections.abc import Callable
from hashlib import sha256
from pathlib import Path
from threading import RLock
from typing import Protocol

from camera_edge import preview_inputs, read_state, watch_directory

from .calibration_journal import Job, Journal, State, exclusive, replacing
from .calibration_plan import Document, candidate, encoded, geometry, progress, snapshot
from .calibration_receipt import watch_receipt
from .config import Plan, parse_plan
from .maintenance import approve_locked, review
from .store import WINDOW

MONITOR = "nfc-camera-monitor.service"  # 普通桥，不包含临时取景单元。
TRAFFIC = "nfc-camera-traffic.service"  # P1 统计写入者。
_UNITS = frozenset({MONITOR, TRAFFIC})  # 控制器不可接受调用方提供的单元。
_LEAD = 5  # 整桶前预留的短暂停稳时间，单位秒。
_OBSERVE = 90  # 新口径首个有效观测的最长核查秒数。
_LOG = logging.getLogger(__name__)
_FAILURES = (OSError, ValueError, TypeError, LookupError, RuntimeError, OverflowError,
             subprocess.SubprocessError, sqlite3.Error)  # 计划、进程与授权依赖可显式处置的故障。


class Services(Protocol):
    """生产服务与隔离进程测试共用的整计划停启边界。"""

    def running(self) -> frozenset[str]:
        """核实两个获准单元的实际运行状态。

        :returns: 允许在切换后恢复的运行单元。
        """
        ...

    def stop(self, units: frozenset[str]) -> None:
        """同步停止指定单元。

        :param units: 确认曾在运行的单元。
        """
        ...

    def start(self, units: frozenset[str]) -> None:
        """只重启原有服务，不动未启用的单元。

        :param units: 应按原意图恢复的单元。
        """
        ...


class UserServices(Services):
    """受限用户服务控制，拒绝临时单元、未知状态和未授权的服务名。"""

    def _call(self, action: str, units: frozenset[str]) -> str:
        """限时调用本机服务管理器，参数不经 shell，不透传管理器输出。

        :param action: 当前固定的生命周期操作。
        :param units: 仅允许普通桥和 P1。
        :returns: 状态查询时的白名单属性。
        """
        if not units or not units <= _UNITS or action not in {"start", "stop", "show"}:
            raise ValueError("不支持该服务操作")
        args = ["/usr/bin/systemctl", "--user", "--no-ask-password", action]
        if action == "show":
            args.append("--property=LoadState,ActiveState,Transient,CanStart,CanStop")
        result = subprocess.run([*args, *sorted(units)], check=True, stdin=subprocess.DEVNULL,
                                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=3 if action == "show" else 24, text=True)
        return result.stdout

    def running(self) -> frozenset[str]:
        """读取稳定的运行意图。未安装的 P1 不自动安装或启动。

        :returns: 可安全恢复的常驻单元名。
        """
        active: set[str] = set()
        for name in sorted(_UNITS):
            values = dict(line.split("=", 1) for line in self._call("show", frozenset({name})).splitlines() if "=" in line)
            if values.get("ActiveState") == "inactive" and values.get("LoadState") in {"not-found", "loaded", "masked"}:
                continue
            if (values.get("ActiveState") != "active" or values.get("LoadState") != "loaded"
                    or values.get("Transient") != "no" or values.get("CanStart") != "yes"
                    or values.get("CanStop") != "yes"):
                raise RuntimeError("服务状态不稳定或无法安全恢复")
            active.add(name)
        return frozenset(active)

    def start(self, units: frozenset[str]) -> None:
        """恢复已批准的原运行意图。

        :param units: 原先运行且当前应恢复的单元。
        """
        self._call("start", units)

    def stop(self, units: frozenset[str]) -> None:
        """请求两个分析相关单元停稳。

        :param units: 本轮实际需要停止的单元。
        """
        self._call("stop", units)


class Publisher:
    """一个私有目录对应一份本机计划。请求只预约，独立循环驱动切换和回读。"""

    def __init__(self, config: Path, runtime: Path, db: Path, state: Path,
                 verify: Callable[[Document, str], bool], *, services: Services | None = None,
                 clock: Callable[[], float] = time.time) -> None:
        """由受限服务启动入口装配本机资源与复核方法。

        :param config: 固定的 P1 计划路径。
        :param runtime: P0 与 P1 共用的本机运行目录。
        :param db: P1 只读进度库路径。
        :param state: 私有日志根目录。
        :param verify: 停机前、持锁时和新桥恢复后的任务及画面复核。
        :param services: 本机用户单元或隔离验收进程。
        :param clock: UTC 秒时间源。
        """
        self.config, self.runtime, self.db = config, runtime, db
        self._verify, self._services, self._clock = verify, services or UserServices(), clock
        self._journal = Journal(state)
        self._lock = RLock()

    def base(self) -> str:
        """读取当前计划的编辑依据。

        :returns: 私有计划文件的字节摘要。
        """
        return snapshot(self.config).digest

    def geometry(self, channel: str) -> Document:
        """取对应通道的已批准几何。

        :param channel: 由受限网关预先核准的通道。
        :returns: 不含源、设备凭据、原始计划或帧的几何。
        """
        return geometry(snapshot(self.config).row(channel))

    def rollback(self, channel: str, *, device: str | None = None) -> Document | None:
        """只提供适用于当前通道的上一版几何。回退同样必须定格、预检和升版。

        :param channel: 获准通道。
        :param device: 安装侧刚核实的实际机位绑定摘要。
        :returns: 可用于创建新草稿的旧几何，移机或已有遮挡改变则不建议回退。
        """
        current = snapshot(self.config)
        current.row(channel)
        for job in self._journal.history():
            if job.channel != channel or job.phase == "accepted":
                continue
            new = parse_plan(job.after).channels[channel]
            if current.plan.channels[channel].fingerprint != new.fingerprint:
                continue
            old = parse_plan(job.before).channels[channel]
            if (job.moved or job.context.get("device") != device
                    or (old.source, old.size, old.exclude) != (new.source, new.size, new.exclude)):
                return None
            rows = job.before["channels"]
            if isinstance(rows, list):
                return geometry(next(row for row in rows if row["id"] == channel))
        return None

    def _boundary(self) -> int:
        """选择下一个留足批准与停稳时间的整桶边界。

        :returns: 生效 UTC 秒。
        """
        return (int(self._clock() + 2 * _LEAD) // WINDOW + 1) * WINDOW

    def preview(self, channel: str, geometry: Document, base: str, moved: bool = False) -> Document:
        """校验整个候选计划，不产生运行副作用。

        :param channel: 机位编号。
        :param geometry: 已完成的单镜图形。
        :param base: 开始编辑时的计划摘要。
        :param moved: 已明确核准新视角及其遮挡。
        :returns: 预计生效时间、修订、确认摘要和影响提示。
        """
        return candidate(self.config, self.db, channel, geometry, base, moved, self._boundary()).summary

    def publish(self, channel: str, geometry: Document, base: str, moved: bool, key: str,
                context: Document, digest: str) -> Document:
        """以幂等键持久预约经确认的候选。任何授权依据均须由调用方独立复核。

        :param channel: 任务指定机位。
        :param geometry: 提交审核的完整几何。
        :param base: 原计划内容摘要。
        :param moved: 是否核准指定的维护中机位。
        :param key: 已授权的唯一提交编号。
        :param context: 稍后用于鉴权的非秘密标识，不能携带可兑换票据。
        :param digest: 已被管理员确认的预检摘要。
        :returns: 已持久化任务的公开状态。
        """
        request = sha256(json.dumps([channel, geometry, base, moved, context, digest],
                                    allow_nan=False, sort_keys=True).encode()).hexdigest()
        previous = self._journal.find(key)
        if previous:
            if previous.request != request:
                raise FileExistsError("发布编号已用于其他确认内容")
            return previous.public()
        if not self._lock.acquire(blocking=False):
            raise FileExistsError("正在切换计划，请稍后核实")
        try:
            with exclusive(self._journal.directory, directory=True):
                previous = self._journal.find(key)
                if previous:
                    if previous.request != request:
                        raise FileExistsError("发布编号已用于其他确认内容")
                    return previous.public()
                activation = self._boundary()
                result = candidate(self.config, self.db, channel, geometry, base, moved, activation)
                if result.summary["digest"] != digest:
                    raise FileExistsError("候选版本或切换窗口已变化，请重新校验")
                if not result.summary["changed"]:
                    raise ValueError("标定内容没有变化，无需升版")
                if not result.original.plan.active(self._clock()) or not self._verify(context, "preflight"):
                    raise PermissionError("任务或定格已失效")
                revision = parse_plan(result.next_plan).channels[channel].revision
                job = Job(key, request, channel, base, digest, revision, activation, moved,
                          context, result.original.raw, result.next_plan)
                self._journal.enqueue(job)
                _LOG.info("已预约标定发布 通道=%s 修订=%d 生效秒=%d", channel, revision, activation)
                return job.public()
        except BlockingIOError as error:
            raise FileExistsError("计划正在切换，请稍后重试") from error
        finally:
            self._lock.release()

    def job(self, key: str) -> Document | None:
        """读取最后提交的状态，不等待服务启动或分析首秒。

        :param key: 发布任务编号。
        :returns: 状态或空，不包含任务授权上下文。
        """
        current = self._journal.find(key)
        return current.public() if current else None

    def _done(self, job: Job, state: State, message: str) -> None:
        """提交终态后释放计划写入权。

        :param job: 在途任务。
        :param state: 应公开的终态。
        :param message: 不含内部资源和凭据的操作结果。
        """
        job.phase, job.state, job.message = "done", state, message
        job.save(self._journal.current)
        _LOG.info("标定发布结束 通道=%s 修订=%d 状态=%s", job.channel, job.revision, state)

    def _prepare(self, job: Job) -> None:
        """临近切换时重验旧计划、任务和实际源，并在停止任何进程前记录运行意图。

        :param job: 已获批的预约任务。
        """
        old = snapshot(self.config)
        if (old.digest != job.base or not old.plan.active(self._clock())
                or self._clock() >= job.activation + 1 or not self._verify(job.context, "preflight")):
            self._done(job, "cancelled", "授权、版本、设备或预约时间已变化，请重新核对")
            return
        self._validate(job)
        units = self._services.running()
        if job.moved and units:
            raise PermissionError("请先结束现场取景并释放独占锁")
        job.units = sorted(units)
        job.stopped_at = int(self._clock() * 1000)
        job.state, job.phase, job.message = "switching", "stopping", "正在暂停整份计划并核对结算进度"
        job.save(self._journal.current)

    def _validate(self, job: Job) -> None:
        """依据当前文件身份和库内进度重算受批候选。

        :param job: 已批准版本，复算不允许隐式改写生效时间。
        """
        rows = job.after["channels"]
        if not isinstance(rows, list):
            raise TypeError("候选日志异常")
        fields = geometry(next(row for row in rows if row["id"] == job.channel))
        result = candidate(self.config, self.db, job.channel, fields, job.base, job.moved, job.activation)
        if result.summary["digest"] != job.digest or encoded(result.next_plan) != encoded(job.after):
            raise FileExistsError("标定依据或计划已更改")

    def _verified_plan(self, job: Job) -> Plan:
        """核实落地内容与现场复核结果，拒绝通过删除维护记录绕过核准。

        :param job: 本次受批任务。
        :returns: 实际生效计划。
        """
        actual = snapshot(self.config)
        if actual.digest != job.target:
            raise FileExistsError("发布后计划内容已变化")
        records, _ = review(self.config, actual.plan)
        if job.moved:
            record = records.get(job.channel)
            if not record or (record.revision, record.fingerprint) != (
                    job.revision, actual.plan.channels[job.channel].fingerprint):
                raise PermissionError("尚未核准新机位")
        return actual.plan

    def _switch(self, job: Job, *, recovering: bool) -> None:
        """停稳旧进程后持目录与文件双重身份锁发布，断电后只接受可证明的结果。

        :param job: 已持久化原计划和服务意图的在途任务。
        :param recovering: 是否由日志重新进入，过期或已被替换的预约不得停止新服务。
        """
        if recovering:
            digest = self.base()
            if digest == job.base:
                if self._clock() >= job.activation + 1 or not self._verify(job.context, "preflight"):
                    raise PermissionError("恢复时授权或窗口已失效")
                self._validate(job)
            elif job.phase != "replacing" or digest != job.target:
                self._done(job, "failed", "当前计划已变化，请核对运行状态")
                return
        active = self._services.running()
        if not active.issubset(job.units):
            raise PermissionError("计划运行意图已变化")
        if active:
            self._services.stop(active)
        if self._services.running():
            raise RuntimeError("旧进程未停稳")
        # 配置目录锁与 P0 来源更新共用；运行目录和文件锁与 A2、P1 共用。
        with (exclusive(self.config.parent, directory=True), exclusive(self.runtime, directory=True),
              exclusive(self.config)):
            if job.phase == "replacing" and self.base() == job.target:
                # 可能在原子替换后、核准前掉电。缺少持久核准时禁止自行补签。
                self._verified_plan(job)
            else:
                self._validate(job)
                prior = progress(self.db, parse_plan(job.before))
                job.prior = {key: value.second for key, value in prior.items()}
                job.phase, job.message = "replacing", "已停稳，正在核准候选计划"
                job.save(self._journal.current)
                if not self._verify(job.context, "locked"):
                    raise PermissionError("停机复核未通过")
                now = self._clock()
                if (now >= job.activation + 1 or now < job.activation - _LEAD
                        or not parse_plan(job.before).active(now) or self.base() != job.base):
                    raise FileExistsError("已错过生效时间或计划变化")
                with replacing(self.config, encoded(job.after)):
                    loaded = snapshot(self.config)
                    if loaded.digest != job.target:
                        raise FileExistsError("切换后计划与核准版本不符")
                    if job.moved:
                        approve_locked(self.config, loaded.plan, job.channel, job.revision)
                    self._verified_plan(job)
            job.phase, job.message = "installed", "已写入新计划，等待预约生效时间"
            job.save(self._journal.current)

    def _restart(self, job: Job) -> None:
        """只在新时段内按先前运行意图恢复，重新进入时跳过已正常启动的单元。

        :param job: 已验证写入和批准状态的发布。
        """
        plan = self._verified_plan(job)
        now = self._clock()
        if now < job.activation:
            if now < job.activation - _LEAD:
                raise RuntimeError("切换期间校时异常")
            return
        if not plan.active(now) or now > job.activation + _OBSERVE:
            raise PermissionError("计划已过期或恢复超时")
        if "device" in job.context and preview_inputs(self.config.parent).get(job.channel) != (
                plan.channels[job.channel].source, job.context["device"]):
            raise PermissionError("切换期间机位绑定变化")
        job.phase, job.message = "restarting", "正在按原运行状态恢复服务"
        job.save(self._journal.current)
        expected = frozenset(job.units)
        active = self._services.running()
        if not active <= expected:
            raise PermissionError("服务运行状态已改变")
        if expected - active:
            self._services.start(expected - active)
        if self._services.running() != expected:
            raise RuntimeError("原服务尚未恢复")
        job.resumed_at = int(self._clock() * 1000)
        job.phase, job.state, job.message = "checking", "waiting", "等待新版本画面及已配置统计项的有效观测"
        job.save(self._journal.current)

    def _observe(self, job: Job) -> None:
        """从新桥和 P1 独立读回生效证据，数据库写入缺测秒不能视为已观测。

        :param job: 等待恢复确认的任务。
        """
        plan = self._verified_plan(job)
        now = self._clock()
        if not plan.active(now) or self._services.running() != frozenset(job.units):
            raise PermissionError("恢复期间计划或服务状态已变化")
        channel = plan.channels[job.channel]
        context = dict(job.context, publishedVersion=channel.version)
        frame = MONITOR not in job.units or self._verify(context, "running")
        analyzing = TRAFFIC in job.units and (plan.mode != "continuous" or read_state(self.config.parent, job.channel).analysis)
        if frame and not analyzing:
            self._done(job, "inactive", "已写入并核准，保持原分析停用状态，待另行启用")
            return
        if not frame:
            if now >= job.activation + _OBSERVE:
                raise RuntimeError("新版本画面核验超时")
            return
        observed = progress(self.db, plan, observe=True)
        for key, status in observed.items():
            if status.observed and key not in job.observed:
                job.observed[key] = status.second
        marker = observed[job.channel]
        heat = not (channel.position_regions and channel.heatmap) or self._verify(context, "heat")
        if marker.observed and heat and (marker.revision, marker.fingerprint, marker.effective) == (
                channel.revision, channel.fingerprint, plan.start):
            self._done(job, "active", "已核实新版本及已配置统计项的有效观测")
            return
        if now >= job.activation + _OBSERVE:
            raise RuntimeError("新版本首帧或有效观测核验超时")

    def _abort(self, job: Job) -> None:
        """未落地时只恢复仍合法的旧计划。换版后存疑时停止本次涉及的单元并请求现场核对。

        :param job: 发生故障的任务。
        """
        if job.phase == "accepted":
            self._done(job, "cancelled", "计划、授权或服务状态已变化，请重新核对后发布")
            return
        expected = frozenset(job.units)
        try:
            original = snapshot(self.config)
            if original.digest == job.base:
                if not job.moved and original.plan.active(self._clock()) and self._verify(job.context, "locked"):
                    review(self.config, original.plan)
                    missing = expected - self._services.running()
                    if missing:
                        self._services.start(missing)
                    if self._services.running() == expected:
                        job.resumed_at = int(self._clock() * 1000)
                        self._done(job, "failed", "切换未完成，旧计划保持不变，原服务状态已复核")
                        return
                self._done(job, "failed", "未替换原计划，需在现场核对机位、授权和服务状态")
                return
        except _FAILURES:
            _LOG.warning("无法确认旧计划状态 通道=%s 修订=%d", job.channel, job.revision)
        if expected:
            try:
                self._services.stop(expected)
            except _FAILURES:
                _LOG.error("暂停异常，需现场检查普通监控和分析单元 通道=%s", job.channel)
        self._done(job, "failed", "切换状态未能确认，请现场核实计划、维护记录和服务状态")

    @property
    def journal(self) -> Path:
        """提供只读阶段通知位置，不向浏览器公开路径。

        :returns: 当前任务的原子替换目标。
        """
        return self._journal.current

    async def drive(self, bridge: Path, done: asyncio.Event) -> None:
        """只在受理、预约边界、首秒、桥就绪、截止和恢复时推进。断开的浏览器不影响执行。

        :param bridge: 需要复核画面时监听的固定套接字。
        :param done: 服务停止信号，在当前受控动作完成后退出。
        """
        wake = asyncio.Event()

        async def wait_until(deadline: int | None) -> None:
            """单次等待事件或指定边界，超时后必须按当前 UTC 重新核准。

            :param deadline: UTC 秒，空闲时没有计时器。
            """
            if done.is_set():
                return
            try:
                delay = None if deadline is None else max(0., deadline - self._clock())
                await asyncio.wait_for(wake.wait(), delay)
            except TimeoutError:
                pass

        async def stop() -> None:
            """将服务退出合并到同一个无轮询等待点。

            :returns: 退出信号已传递。
            """
            await done.wait()
            wake.set()

        stopper = asyncio.create_task(stop())
        try:
            while not done.is_set():
                wake.clear()
                with watch_directory(self.journal.parent, wake.set, suffixes=(self.journal.name,)):
                    job = await asyncio.to_thread(self._journal.find)
                    if not job or job.phase == "done":
                        await wait_until(None)
                        continue
                    if job.phase in {"accepted", "installed"}:
                        await wait_until(job.activation - (_LEAD if job.phase == "accepted" else 0))
                if done.is_set():
                    break
                if job.phase != "checking":
                    await asyncio.to_thread(self.tick, observe=False)
                    continue
                with watch_receipt(self.db, job.channel, bridge if MONITOR in job.units else None, wake.set):
                    wake.clear()
                    await asyncio.to_thread(self.tick)
                    latest = await asyncio.to_thread(self._journal.find)
                    if latest and latest.key == job.key and latest.phase == "checking":
                        await wait_until(job.activation + _OBSERVE)
        finally:
            stopper.cancel()
            await asyncio.gather(stopper, return_exceptions=True)

    def tick(self, *, observe: bool = True) -> None:
        """在工作线程按一次通知推进。服务操作有超时，浏览器断开不取消已受理的任务。

        :param observe: 新启动后先让调度器挂上通知，再核查首个有效秒。
        :raises OSError: 任务记录不可读写，需要运维核查后按日志恢复。
        """
        # 独立工作线程可等同进程的受理动作完成。外部进程占有目录时交由服务管理器退避恢复。
        with self._lock, exclusive(self._journal.directory, directory=True):
            job = self._journal.find()
            if not job or job.phase == "done":
                return
            now = self._clock()
            if job.phase == "accepted" and now < job.activation - _LEAD:
                return
            try:
                recovering = job.phase != "accepted"
                if job.phase == "accepted":
                    self._prepare(job)
                if job.phase in {"stopping", "replacing"}:
                    self._switch(job, recovering=recovering)
                if job.phase in {"installed", "restarting"}:
                    self._restart(job)
                if job.phase == "checking" and observe:
                    self._observe(job)
            except _FAILURES as error:
                _LOG.warning("标定发布未完成 通道=%s 阶段=%s 原因=%s", job.channel, job.phase, type(error).__name__)
                self._abort(job)
