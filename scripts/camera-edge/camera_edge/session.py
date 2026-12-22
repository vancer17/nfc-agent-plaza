"""单路会话监督。隔离解码与归档进程，重连切代，保留一张可交付的最新帧。"""

import asyncio
import json
import logging
import os
import random
import signal
import socket
import sys
import time
import uuid
from collections import Counter, deque
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager, suppress
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path

from .client import native_length
from .config import Channel, Settings
from .decoder import DETAIL_FLAG, DETAIL_SIZE, HEIGHT, MAX_AGE_NS, SOURCE_FLAG, WIDTH
from .inventory import InventoryError
from .policy import Budget, p95
from .recovery import Recovery

LOG = logging.getLogger("edge")
FRAME_BYTES = WIDTH * HEIGHT * 3  # 固定输出 BGR24 帧的字节数。
_DETAIL_BYTES = DETAIL_SIZE[0] * DETAIL_SIZE[1] * 3  # 细节帧与普通帧共享一个序号和时钟。


@asynccontextmanager
async def child(data: dict[str, object]) -> AsyncIterator[asyncio.subprocess.Process]:
    """私有管道启动工作进程，停止时清理整个进程组，包括网关后代。"""
    proc = await asyncio.create_subprocess_exec(
        sys.executable, "-m", "camera_edge.worker", start_new_session=True,
        stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        limit=FRAME_BYTES, pass_fds=(int(str(data["native_fd"])),) if "native_fd" in data else (),
    )
    try:
        if not proc.stdin:
            raise OSError
        proc.stdin.write(json.dumps(data).encode() + b"\n")
        await proc.stdin.drain()
        yield proc
    finally:
        with suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGTERM)
        # 清空 stdout，避免子进程退出后仍被管道高水位拖住。
        with suppress(TimeoutError, BrokenPipeError, ConnectionResetError):
            await asyncio.wait_for(proc.communicate(), 3.0 if "archive" in data else 1.0)
        with suppress(ProcessLookupError):
            os.killpg(proc.pid, signal.SIGKILL)
        if proc.returncode is None:
            with suppress(TimeoutError):
                await asyncio.wait_for(proc.wait(), 1)


async def event(proc: asyncio.subprocess.Process) -> dict[str, object]:
    """读一条内部消息，子进程异常退出或未写完时交由本通道恢复。"""
    if not proc.stdout:
        raise OSError
    line = await proc.stdout.readline()
    if not line:
        raise OSError
    message = json.loads(line)
    if not isinstance(message, dict) or "event" not in message:
        raise ValueError
    return message


class Session:
    """单通道授权、健康和最新帧的唯一状态源，仅在监督进程的事件循环写入。"""

    def __init__(self, config: Settings, channel: Channel, binary: Path, budget: Budget) -> None:
        """初始化无帧状态，统计跨代累加，帧序号在每次重新连接时清零。"""
        self.config, self.channel, self.binary, self.budget = config, channel, binary, budget
        self.state = "unbound"
        self.last_seen_ms: int | None = None
        self.archive = "waiting" if channel.archive else "disabled"
        self.epoch = ""
        self.seq = 0
        self.stats: Counter[str] = Counter()
        self.ages: deque[tuple[float, float]] = deque(maxlen=100)
        self.latest: tuple[dict[str, object], bytes] | None = None
        self.source_pixels = self.detail = b""
        self.source_subscribers = self.detail_subscribers = 0
        self.changed = asyncio.Event()
        self.status_listeners: set[asyncio.Event] = set()
        self._last_status: tuple[object, ...] = ()
        self._expires: asyncio.TimerHandle | None = None
        self.detail_until = 0.
        self.last = self.started = 0.0
        self.error = ""
        self.first_ms: int | None = None
        self.kind = ""
        self.recovery: Recovery | None = None
        self.effective = channel.fps
        self.native_control: socket.socket | None = None
        self._native_reader: asyncio.StreamWriter | None = None

    def transition(self, value: str) -> None:
        """切换状态时立即使无效帧失效，日志只使用内部标识。

        :param value: 当前健康状态。
        """
        if self.state != value:
            LOG.info("channel=%s state=%s reason=%s", self.channel.id, value, self.error)
            self.state = value
        if value != "online":
            self.latest = None
            self.source_pixels = self.detail = b""
            self._notify()
            self.detail_until = 0.
            self.end_native()

    def notify_status(self, *, force: bool = False) -> None:
        """只在状态、代次、画幅、时效或操作策略变化时唤醒目录订阅者。

        :param force: 复核配置后即使画面未变也要通知操作状态变化。
        """
        if self._expires:
            self._expires.cancel()
            self._expires = None
        if not self.status_listeners:
            return
        media = self.latest[0] if self.latest else {}
        # 与 status() 提供的整毫秒帧龄口径一致。新帧抵达就替换一次性期限。
        remaining = self.last + (MAX_AGE_NS // 1_000_000 + 1) / 1000 - time.monotonic()
        fresh = self.latest is not None and remaining > 0
        if fresh:
            self._expires = asyncio.get_running_loop().call_later(remaining, self.notify_status)
        current = self.state, self.epoch, media.get("source_width"), media.get("source_height"), fresh
        if force or current != self._last_status:
            self._last_status = current
            for listener in self.status_listeners:
                listener.set()

    def _notify(self) -> None:
        """唤醒等待当前代次的全部读者，各连接自行跳至最新帧。

        :returns: 无。
        """
        old, self.changed = self.changed, asyncio.Event()
        old.set()
        self.notify_status()

    def start_native(self, request: dict[str, object], writer: asyncio.StreamWriter) -> None:
        """只向同账号、核实过来源和画幅的唯一消费者开放当前代。仅移交连接，不外传回环地址。"""
        if (self.state != "online" or not self.latest or self.native_control is None
                or self.budget.level >= 2 or self._native_reader is not None):
            raise PermissionError
        meta = self.latest[0]
        width, height = request.get("width"), request.get("height")
        if (not isinstance(width, int) or not isinstance(height, int)
                or request != {"channel": self.channel.id, "source": self.channel.source_id,
                               "width": meta.get("source_width"), "height": meta.get("source_height")}
                or meta.get("epoch") != self.epoch
                or not 0 <= time.monotonic_ns() - int(str(meta.get("recv_mono_ns"))) <= MAX_AGE_NS):
            raise PermissionError
        native_length(width, height)
        peer = writer.get_extra_info("socket")
        socket.send_fds(self.native_control, [bytes([self.budget.level])], [peer.fileno()])
        self._native_reader = writer

    def end_native(self, writer: asyncio.StreamWriter | None = None) -> None:
        """同时关闭移交到工作进程的同一连接，退出、撤销和换代都不会留下持续媒体流。"""
        active = self._native_reader
        if active and (writer is None or writer is active):
            self._native_reader = None
            peer = active.get_extra_info("socket")
            if peer is not None:
                with suppress(OSError):
                    peer.shutdown(socket.SHUT_RDWR)
            active.close()

    def native_budget(self) -> None:
        """只对活动源流发降档通知，压力持续则先停止预览，保留分析资源。"""
        if self._native_reader and self.native_control:
            if self.budget.level < 2:
                with suppress(OSError):
                    self.native_control.send(bytes([self.budget.level]))
                    return
            self.end_native()

    def clear_binding(self, state: str) -> None:
        """撤销后立即清空上一来源的交付信息，只保留通道累计计数。"""
        self.recovery = None
        if state == "unbound":
            self.last_seen_ms = None
        self.kind = self.epoch = self.error = ""
        self.seq, self.last, self.first_ms = 0, 0, None
        self.ages.clear()
        self.effective = self.channel.fps
        self.archive = "waiting" if self.channel.archive else "disabled"
        self.transition(state)

    def age_p95(self) -> float | None:
        """每路单独统计最近五秒的接收至就绪耗时，空窗不报告零延迟。"""
        cutoff = time.monotonic() - 5
        values = [ms for at, ms in self.ages if at > cutoff]
        return p95(values) if values else None

    def status(self) -> dict[str, object]:
        """对外仅报告状态、来源能力和计数器，永不传递私有地址。"""
        media = self.latest[0] if self.latest else {}
        age = self.age_p95()
        return {
            "source_id": self.channel.source_id, "kind": self.kind, "state": self.state,
            "epoch": self.epoch, "seq": self.seq, "archive": self.archive, "error": self.error,
            "configured_fps": self.channel.fps, "fps": self.effective, "first_ms": self.first_ms,
            "last_seen_ms": self.last_seen_ms,
            "last_frame_ms": int((time.monotonic() - self.last) * 1000) if self.last else None,
            "age_p95_ms": round(age, 2) if age is not None else None, "counters": dict(self.stats),
            "recovery": self.recovery.status() if self.recovery else None,
            "media": {k: media[k] for k in (
                "codec", "source_width", "source_height", "input_fps", "video_bps", "gop_seconds",
            ) if k in media},
        }

    def snapshot(self, after: str, detail: bool = False, *, native: bool = False) -> tuple[dict[str, object], bytes]:
        """按消费方游标返回当前代次的有效帧，细节订阅仅续租同一通道的下一次抽样。

        :param native: 是否请求同次解码的源尺寸 BGR。
        :param after: 调用方已消费的最后一个游标。
        :param detail: 是否要求来自源帧的高分辨率抽样。
        :returns: 经过新鲜度检查的同帧元数据和像素，或空响应。
        """
        if self.latest and self.state == "online":
            meta, image = self.latest
            age = time.monotonic_ns() - int(str(meta["recv_mono_ns"]))
            if 0 <= age <= MAX_AGE_NS:
                if detail:
                    self.detail_until = time.monotonic() + 1.5
                if meta["cursor"] == after or (detail and not self.detail) or (native and not self.source_pixels):
                    return {"ok": False, "reason": "unchanged"}, b""
                self.stats["snapshots"] += 1
                if native:
                    return dict(meta, width=meta["source_width"], height=meta["source_height"],
                                length=len(self.source_pixels)), self.source_pixels
                if detail:
                    return dict(meta, width=DETAIL_SIZE[0], height=DETAIL_SIZE[1], length=_DETAIL_BYTES), self.detail
                return meta, image
        return {"ok": False, "reason": "unavailable"}, b""

    async def _record(self, url: str) -> None:
        """录像失败单独重试，写盘或读取挂起也不阻塞分析。"""
        if not self.config.archive:
            return
        config = asdict(self.config.archive)
        config.update(authorized=True, mount=str(self.config.archive.mount))
        while True:
            self.archive = "starting"
            try:
                async with child({"archive": config, "url": url, "name": self.channel.id}) as proc:
                    while True:
                        msg = await asyncio.wait_for(event(proc), timeout=20)
                        self.archive = str(msg["event"])
                        if self.archive not in {"waiting_keyframe", "recording", "finalized"}:
                            break
                        if self.archive == "finalized":
                            self.stats["segments"] += 1
            except (ValueError, OSError):
                self.archive = "archive_unavailable"
            self.stats["archive_failures"] += 1
            LOG.warning("channel=%s archive=%s", self.channel.id, self.archive)
            await asyncio.sleep(30)

    async def _frame(self, proc: asyncio.subprocess.Process, meta: dict[str, object]) -> None:
        """完整读取同一帧，拒绝陈旧输出。序号供多个独立订阅者判定缺口。"""
        if not proc.stdout or meta.get("width") != WIDTH or meta.get("height") != HEIGHT:
            raise ValueError
        payload = await proc.stdout.readexactly(FRAME_BYTES)
        extra = await proc.stdout.readexactly(_DETAIL_BYTES) if meta.pop("detail", False) is True else b""
        original = b""
        if meta.pop("source_pixels", False) is True:
            width, height = meta["source_width"], meta["source_height"]
            if type(width) is not int or type(height) is not int:
                raise ValueError
            original = await proc.stdout.readexactly(native_length(width, height) * 2)
        now = time.monotonic_ns()
        if self.last and now / 1e9 - self.last >= 3:
            self.error = "stream_gap"
            raise OSError
        received_ns = int(str(meta["recv_mono_ns"]))
        age = now - received_ns
        if self.recovery and self.recovery.pending and 0 <= age <= MAX_AGE_NS:
            await self.recovery.confirm(received_ns)
            now = time.monotonic_ns()
            age = now - received_ns
        self.ages.append((now / 1e9, age / 1e6))
        if not 0 <= age <= MAX_AGE_NS:
            self.stats["stale"] += 1
            return
        if self.seq == 0:
            self.first_ms = int((now / 1e9 - self.started) * 1000)
        self.seq += 1
        self.stats["frames"] += 1
        self.last_seen_ms = time.time_ns() // 1_000_000
        self.last = now / 1e9
        self.error = ""
        self.transition("online")
        meta.pop("event")
        # 这是 P0 完成收帧的交付 UTC，不代表摄像头曝光 UTC，也不用于判定源 PTS 连续性。
        meta.update(ok=True, channel_id=self.channel.id, source_id=self.channel.source_id,
                    epoch=self.epoch, seq=self.seq, cursor=f"{self.epoch}.{self.seq}",
                    pixel_format="bgr24", configured_fps=self.channel.fps, length=FRAME_BYTES,
                    quality="reduced" if meta["fps"] != self.channel.fps else "normal",
                    observed_utc=datetime.now(UTC).isoformat())
        self.latest = meta, payload
        self.detail, self.source_pixels = extra, original
        self._notify()

    async def _receive(self, proc: asyncio.subprocess.Process) -> None:
        """预热及稳态按有效帧计时，心跳和拒收事件不能掩盖无帧。"""
        recorder = None
        monitor = None
        url = ""
        options = 0
        try:
            while True:
                now = time.monotonic()
                elapsed = now - (self.last or self.started)
                if self.last and elapsed >= 3:
                    self.transition("stalled")
                if elapsed >= (10 if self.last else 20):
                    self.error = "frame_timeout"
                    raise TimeoutError
                target = self.budget.rate(self.channel)
                wanted = DETAIL_FLAG if self.detail_subscribers or time.monotonic() < self.detail_until else 0
                if self.source_subscribers:
                    wanted |= SOURCE_FLAG
                if (self.effective != target or wanted != options) and proc.stdin:
                    proc.stdin.write(bytes([target | wanted]))
                    await proc.stdin.drain()
                    self.effective, options = target, wanted
                try:
                    msg = await asyncio.wait_for(event(proc), 1)
                except TimeoutError:
                    continue
                name = str(msg["event"])
                if name == "connected":
                    self.transition("connecting")
                    url = str(msg["url"])
                elif name == "warmup":
                    self.transition("warmup")
                elif name in ("rejected", "sampled_out", "stale"):
                    self.stats[name] += 1
                elif name == "frame":
                    await asyncio.wait_for(self._frame(proc, msg), 2)
                    # 候选确认前不启动录像，也不创建第二个媒体连接。
                    if self.state == "online":
                        if self.channel.archive and recorder is None and url:
                            recorder = asyncio.create_task(self._record(url))
                        if self.recovery and monitor is None:
                            monitor = asyncio.create_task(self.recovery.monitor())
                elif name == "auth_required":
                    self.error = name
                    raise PermissionError
                else:
                    self.error = name
                    raise OSError
        finally:
            # 进程组和录像收尾可能仍需数秒，期间不能继续报告在线或覆盖已撤销状态。
            if self.state == "online":
                self.error = self.error or "worker_lost"
                self.transition("auth_required" if self.error == "auth_required" else "retrying")
            # 一次取消全部独立任务，收尾中途再次被撤销也不能遗留正在取流的录像进程。
            children = [task for task in (monitor, recorder) if task is not None]
            for task in children:
                task.cancel()
            if recorder:
                # 先终止采集与网关，录像进程单独收尾，避免撤销期间继续拉流。
                with suppress(ProcessLookupError):
                    os.killpg(proc.pid, signal.SIGTERM)
                self.archive = "waiting"
            if children:
                await asyncio.gather(*children, return_exceptions=True)

    async def run(self, data: dict[str, object]) -> None:
        """每代独立启动，稳定后复位退避。明确拒绝授权时等待管理员更新绑定。"""
        self.kind = str(data["kind"])
        delay = 1
        while True:
            self.epoch = uuid.uuid4().hex
            self.seq, self.last, self.first_ms = 0, 0, None
            self.ages.clear()
            self.effective = self.budget.rate(self.channel)
            try:
                candidate = data
                if self.recovery:
                    self.transition("checking_address")
                    candidate = await self.recovery.prepare()
                self.error = ""
                self.transition("connecting")
                self.started = time.monotonic()
                control, tap = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
                with control, tap:
                    control.setblocking(False)
                    self.native_control = control
                    async with child({"binary": str(self.binary), "source": candidate, "fps": self.effective,
                                      "channel_id": self.channel.id, "source_id": self.channel.source_id,
                                      "native_fd": tap.fileno(), "epoch": self.epoch}) as proc:
                        tap.close()
                        await self._receive(proc)
            except InventoryError as exc:
                self.error = exc.code
                if self.error == "auth_required":
                    self.transition("auth_required")
                    return
            except PermissionError:
                self.error = "auth_required"
                self.transition("auth_required")
                return
            except (OSError, ValueError, asyncio.IncompleteReadError):
                if not self.error:
                    self.error = "worker_lost"
            except (RuntimeError, TypeError, KeyError, OverflowError) as exc:
                LOG.error("channel=%s 监督异常 type=%s", self.channel.id, type(exc).__name__)
                self.error = "supervisor_error"
            finally:
                self.native_control = None
                self.end_native()
                if self.recovery:
                    self.recovery.reject(self.error or "worker_lost")
            self.stats["restarts"] += 1
            if self.seq:
                self.stats["gaps"] += 1
            if self.seq >= 30:
                delay = 1
            self.transition("retrying")
            await asyncio.sleep(random.uniform(0.8, 1.0) * delay)
            delay = min(30, delay * 2)
