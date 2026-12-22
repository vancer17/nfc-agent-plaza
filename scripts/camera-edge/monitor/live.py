"""工作台同源控制与兼容视频网关。只监听 Caddy 代理的私有 Unix 套接字。"""

import asyncio
import json
import logging
import re
import secrets
import sqlite3
import time
from collections import Counter, defaultdict
from collections.abc import AsyncIterator
from contextlib import AsyncExitStack, aclosing, asynccontextmanager
from dataclasses import dataclass, field
from fractions import Fraction
from typing import Any
from urllib.parse import urlsplit

from aiortc.exceptions import (
    InternalError,
    InvalidAccessError,
    InvalidStateError,
    OperationError,
)
from websockets.asyncio.server import ServerConnection
from websockets.exceptions import ConnectionClosed

from camera_edge import read_state, sample_frames, status_updates, watch_directory
from camera_edge.decoder import MAX_AGE_NS
from traffic import AnalysisFrame, subscribed
from traffic.config import Channel

from .access import Access, Grant
from .bridge import Reply, _encode, _unique
from .observations import Observations
from .rtc import publish
from .timing import presentation_window
from .video import Hub

_LOG = logging.getLogger(__name__)
_ID = re.compile("[A-Za-z0-9_-]{1,48}")  # 窗口标识只在当前控制会话内有效。
_OVERLOAD = 4429  # 明确额度已满，浏览器应等待人工重试，禁止切换到逐帧轮询。
type Message = dict[str, Any]  # 解码后须在分派前逐操作校验字段和权限。


def _parse(raw: str | bytes) -> Message:
    """拒绝二进制命令、重名字段及多条混合命令。"""
    if not isinstance(raw, str):
        raise TypeError
    data = json.loads(raw, object_pairs_hook=_unique)
    if not isinstance(data, dict) or not isinstance(data.get("op"), str):
        raise TypeError
    return data


async def _send(ws: ServerConnection, **data: object) -> None:
    """控制通道有独立的短发送上限，不因媒体背压堆积消息。"""
    await asyncio.wait_for(ws.send(json.dumps(data, separators=(",", ":"), allow_nan=False)), .5)


@dataclass(slots=True)
class Session:
    """每页一条控制连接，媒体和热度均从属于同一凭据。"""

    ws: ServerConnection
    grant: Grant
    key: str = field(default_factory=lambda: secrets.token_urlsafe(24))
    jobs: dict[str, asyncio.Task[None]] = field(default_factory=dict)
    focus: dict[str, bool] = field(default_factory=dict)
    tracking: dict[str, str] = field(default_factory=dict)  # 单个视频窗口只允许一份编号订阅。
    closed: bool = False

    async def stop(self, code: int) -> None:
        """先阻止交付并取消所有媒体任务，再等待对端断开。"""
        if not self.closed:
            self.closed = True
            pending = list(self.jobs.values())
            for task in pending:
                task.cancel()
            await asyncio.gather(self.ws.close(code), *pending, return_exceptions=True)


class Gateway:
    """同一网关下限制订阅、协商和队列数量，按五秒边界共享热度快照。"""

    def __init__(self, access: Access) -> None:
        """不直接持有摄像头地址和网关凭据。"""
        self.access = access
        self.bridge = access.bridge
        self.hub = Hub(self.bridge)
        self.sessions: dict[str, Session] = {}
        self.cache: dict[tuple[str, str, str, str], asyncio.Task[Reply]] = {}
        self.bucket = -1
        self.state: dict[str, tuple[object, ...]] | None = None
        self.status: asyncio.Task[None] | None = None
        self.observations = Observations(self.bridge.observations, self.bridge.plan)
        self._delivery: defaultdict[str, Counter[str]] = defaultdict(Counter)
        self._next_metrics = time.monotonic() + 60

    def _allowed(self, session: Session) -> bool:
        """帧级检查不打开文件或数据库，后台统一撤销失效计划。"""
        return not session.closed and self.access.valid(session.grant)

    async def revoke(self) -> None:
        """配对库外部变更后一次复核所有活动授权，同时取消对应控制、媒体和分析任务。"""
        denied = self.access.revoked({s.grant for s in self.sessions.values()})
        if denied:
            await asyncio.gather(*(s.stop(4401) for s in self.sessions.values() if s.grant in denied))

    @asynccontextmanager
    async def watch_access(self) -> AsyncIterator[None]:
        """与网关同生命周期监听 SQLite 主文件和事务文件，合并同批写入通知。

        :yields: 可接受新会话的监听作用域。
        """
        database = self.access.database
        files = tuple(database.name + suffix for suffix in ("", "-wal", "-journal"))
        changed = asyncio.Event()

        async def check() -> None:
            """事务写入与日志清理可能分批到达。进行中的复核结束后继续处理新增通知。"""
            while True:
                await changed.wait()
                changed.clear()
                await self.revoke()

        with watch_directory(database.parent, changed.set, suffixes=files):
            async with asyncio.TaskGroup() as tasks:
                worker = tasks.create_task(check())
                try:
                    yield
                finally:
                    worker.cancel()

    async def poll(self) -> None:
        """回收过期内存租约及指标。此处不读授权库或分析结果。"""
        if time.monotonic() >= self._next_metrics:
            # 投递按各观看窗口累计，不保存播放时戳或目标信息。
            if self._delivery:
                _LOG.info("预览对时分钟汇总 %s", json.dumps(self._delivery, ensure_ascii=False))
                self._delivery.clear()
            self._next_metrics = time.monotonic() + 60
        self.access.expire()
        expired = [s for s in self.sessions.values() if not s.closed and not self._allowed(s)]
        if expired:
            await asyncio.gather(*(s.stop(4401) for s in expired))
        if self.bucket != int((time.time() - 1.2) // 5):
            self.cache.clear()

    async def _watch_status(self) -> None:
        """首个窗口登录时订阅 P0。仅遇到断连才重试，采集进程失联时主动标记离线。"""
        delay = .1
        while self.sessions:
            try:
                async with aclosing(status_updates(self.bridge.runtime)) as source:
                    async for rows in source:
                        delay = .1
                        await self._refresh(rows)
            except OSError:
                await self._refresh({})
                await asyncio.sleep(delay)
                delay = min(delay * 2, 5.)

    async def _refresh(self, status: dict[str, object]) -> None:
        """按机位权限通知受影响的浏览器，忽略计数和最后接收时间的变化。

        :param status: 当前 P0 快照或断开时的空目录。
        """
        listing = await asyncio.to_thread(self.bridge.directory, status)
        rows = listing.meta["channels"]
        if not isinstance(rows, list):
            return
        state: dict[str, tuple[object, ...]] = {}
        for item in rows:
            device = item.get("device", {})
            key = item["id"]
            raw = status.get(key)
            epoch = raw.get("epoch") if isinstance(raw, dict) else None
            state[key] = item["online"], device.get("state"), device.get("revision"), epoch
        if self.state is not None and self.state != state:
            changed = {key for key in state if self.state.get(key) != state[key]}
            await asyncio.gather(*(_send(s.ws, op="refresh") for s in self.sessions.values()
                                   if not s.closed and s.grant.channels & changed), return_exceptions=True)
        self.state = state

    async def close(self) -> None:
        """计划结束或主动停止时回收全部视频连接和授权句柄。"""
        if self.status is not None:
            self.status.cancel()
            await asyncio.gather(self.status, return_exceptions=True)
        await asyncio.gather(*(s.stop(4409) for s in self.sessions.values()))
        await self.observations.close()
        self.access.close()

    def _measured(self, item: AnalysisFrame) -> dict[str, object]:
        """通过分析权限和对时核验后，交付同帧实测框与观测证据。

        :param item: 本次即将发送的有效分析观测。
        :returns: WebRTC、MSE 与同帧 JPEG 共用的扩展字段。
        """
        data: dict[str, object] = {"boxes": [[round(v, 5) for v in box] for box in item.boxes]}
        if item.tracking is not None:
            data.update(analysisVersion=2, tracking=item.tracking)
        return data

    async def _tracks(self, session: Session, data: Message, channel: Channel) -> None:
        """等待分析或媒体发送事件，只有两个时钟确实匹配时才交付。

        :param session: 包含单独分析权限的本次控制连接。
        :param data: 绑定当前播放窗口的订阅。
        :param channel: 版本和查看范围已核验的机位。
        """
        key, name = data["id"], channel.key
        target = session.key, data["stream"], session.grant.proof, name
        timelines = self.bridge.timelines
        with timelines.watch(target) as changed:
            # 允许网页先订阅标框，随后才完成视频协商。无对应窗口时一次性超时退出。
            async with asyncio.timeout(8):
                while not (clock := timelines.get(target)) or not clock.epoch:
                    await changed.wait()
                    changed.clear()
            while self._allowed(session) and timelines.get(target) is clock:
                epoch = clock.epoch
                last: Fraction | None = None
                item: AnalysisFrame | None = None
                async with self.observations.watch(name, epoch, changed=changed) as queue:
                    while self._allowed(session):
                        await changed.wait()
                        changed.clear()
                        if not self._allowed(session) or timelines.get(target) is not clock or clock.epoch != epoch:
                            break
                        if not queue.empty():
                            if item is not None:
                                self._delivery[name]["unmapped"] += 1
                            item = queue.get_nowait()
                        elif item is None:
                            # 原画幅快于分析时，单独到达的媒体事件不产生新的观测。
                            continue
                        if item is not None:
                            frame = item.frame
                            if last is not None and frame.pts <= last:
                                item = None
                                continue
                            stamp = clock.find(epoch, frame.pts)
                            age = time.monotonic_ns() - frame.received
                            fresh = 0 <= age <= MAX_AGE_NS
                            if fresh and stamp is not None:
                                if (not self.bridge.authorized() or self.bridge.plan.mode == "continuous"
                                        and not read_state(self.bridge.config.parent, name).analysis):
                                    break
                                await _send(session.ws, op="tracks", id=key, tracks={
                                    "mode": clock.mode, "stamp": stamp, "windowMs": presentation_window(channel.fps),
                                    "ageMs": age // 1_000_000,
                                    **self._measured(item),
                                })
                                self._delivery[name]["measured"] += 1
                                last, item = frame.pts, None
                                continue
                            if fresh and not clock.passed(epoch, frame.pts):
                                continue  # 实测先到，等待本窗口发出相同源时间的媒体帧。
                            self._delivery[name]["unmapped"] += 1
                            item = None
                        if last is not None:
                            # 上游失效或媒体已跳过实测帧。通知清框，不能伪造有效空场。
                            await _send(session.ws, op="tracks", id=key, tracks=None)
                            self._delivery[name]["unavailable"] += 1
                            last = None
                if last is not None and self._allowed(session):
                    await _send(session.ws, op="tracks", id=key, tracks=None)

    async def _heat(self, session: Session, data: Message) -> None:
        """新订阅先发一份完整数据，之后对齐 P1 已提交的片段并跳过过期任务。"""
        key = data["channel"], data["metric"], data["period"]
        request = json.dumps({"op": "heat", "shop": self.bridge.plan.shop, "gateway": self.bridge.plan.gateway,
                              "channel": key[0], "metric": key[1], "period": key[2],
                              "version": data["version"]}).encode()
        while self._allowed(session):
            bucket = int((time.time() - 1.2) // 5)
            if bucket != self.bucket:
                self.cache.clear()
                self.bucket = bucket
            epoch = self.hub.epochs.get(key[0])
            if epoch is None:
                reply = await asyncio.to_thread(self.bridge.respond, request)
            else:
                index = (*key, epoch)
                if index not in self.cache:
                    self.cache[index] = asyncio.create_task(asyncio.to_thread(self.bridge.respond, request))
                reply = await asyncio.shield(self.cache[index])
            if not self._allowed(session):
                break
            if self.bridge.plan.mode == "continuous" and not read_state(self.bridge.config.parent, key[0]).analysis:
                self.cache.clear()
                await _send(session.ws, op="error", id=data["id"], reason="unavailable")
                return
            if reply.meta.get("ok") and (not epoch or epoch == self.hub.epochs.get(key[0])):
                await _send(session.ws, op="heat", id=data["id"], heat=reply.meta["heat"])
            elif reply.meta.get("reason") == "denied":
                raise PermissionError
            else:
                await _send(session.ws, op="error", id=data["id"], reason="unavailable")
            await asyncio.sleep(max(.05, (bucket + 1) * 5 + 1.2 - time.time()))

    async def _video(self, session: Session, data: Message, channel: Channel, media: ServerConnection | None) -> None:
        """控制和二进制媒体分开承载。两种播放方式都只取同一遮挡编码器的输出。"""
        key = data["id"]

        def focused() -> bool:
            """同路任一用户选中时都保护该通道帧率。"""
            return session.focus.get(key, False)

        def allowed() -> bool:
            """取消订阅立即阻止后续帧。"""
            return self._allowed(session) and key in session.jobs

        async def answer(sdp: str) -> None:
            """回复与本次请求对应的服务端信令。"""
            await _send(session.ws, op="answer", id=key, sdp=sdp)

        async with self.hub.watch(channel, media is not None, focused) as viewer:
            target = session.key, key, session.grant.proof, channel.key
            with self.bridge.timelines.bind(target, viewer.clock):
                if media is None:
                    await publish(viewer, data["sdp"], urlsplit(self.access.origin).hostname or "", allowed, answer)
                    raise OSError("媒体连接结束")
                first = True
                while allowed():
                    part = await viewer.next()
                    if not allowed():
                        break
                    async with asyncio.timeout(.5):
                        if first:
                            if viewer.init is None:
                                raise OSError("视频初始化段缺失")
                            mime, header = viewer.init
                            await _send(media, op="init", mime=mime)
                            await media.send(header)
                            first = False
                        await media.send(part.data)
                        viewer.clock.sent(part.source, part.pts, part.received)

    async def _jpeg(self, session: Session, data: Message, channel: Channel, media: ServerConnection) -> None:
        """JPEG 复用已认证媒体连接，每条消息只包含同帧遮挡图像和对应观测。

        :param session: 仍在授权期内的控制连接。
        :param data: 已核准的机位、分析权限及订阅号。
        :param channel: 本轮固定的来源与标定。
        :param media: 独立二进制连接，发送阻塞只终止本窗口。
        :returns: 无。
        """
        key = channel.key
        frames = sample_frames(self.bridge.runtime, key, channel.source, channel.size)
        last = 0
        async with AsyncExitStack() as stack:
            await stack.enter_async_context(aclosing(frames))
            queue = None
            async for meta, pixels in frames:
                if not self._allowed(session) or data["id"] not in session.jobs:
                    raise PermissionError
                frame = subscribed(channel, meta, pixels, time.monotonic_ns())
                result = None
                if data["analysis"]:
                    if queue is None:
                        queue = await stack.enter_async_context(self.observations.watch(key, frame.epoch, image=True))
                    try:
                        # 只等待本次画面对应的观测。超时或分析暂停仍可交付无框预览。
                        async with asyncio.timeout(min(.3, .9 / channel.fps)):
                            result = await queue.get()
                            while result and result.frame.seq <= last:
                                result = await queue.get()
                    except TimeoutError:
                        result = None
                if result:
                    if result.frame.epoch != frame.epoch or result.frame.channel != key:
                        raise PermissionError
                    frame = result.frame
                if frame.seq <= last or not self.bridge.plan.active(frame.utc) or abs(time.time() - frame.utc) > 1.1:
                    continue
                image = await asyncio.to_thread(_encode, channel, frame)
                if not self._allowed(session) or not self.bridge.authorized():
                    raise PermissionError
                if result:
                    if self.bridge.plan.mode == "continuous" and not read_state(self.bridge.config.parent, key).analysis:
                        continue
                    image = Reply(dict(image.meta, **self._measured(result)), image.jpeg, image.received_ns)
                if 0 <= time.monotonic_ns() - frame.received <= MAX_AGE_NS:
                    await asyncio.wait_for(media.send(image.wire()), .5)
                    last = frame.seq
        raise OSError("抽样连接结束")

    async def _run(self, session: Session, data: Message, channel: Channel, media: ServerConnection | None) -> None:
        """单个协商失败只回退相应窗口，日志不打印提议、地址、凭据或帧数据。"""
        reason = "unavailable"
        try:
            if data["op"] == "jpeg" and media is not None:
                await self._jpeg(session, data, channel, media)
            elif data["op"] == "heat":
                await self._heat(session, data)
            elif data["op"] == "tracks":
                await self._tracks(session, data, channel)
            else:
                await self._video(session, data, channel, media)
            return
        except PermissionError:
            reason = "denied"
        except BlockingIOError:
            reason = "overload"
        except (OSError, ConnectionClosed):
            pass
        except (InternalError, InvalidAccessError, InvalidStateError, OperationError, RuntimeError,
                AssertionError, ValueError, TypeError, LookupError, AttributeError, OverflowError) as error:
            _LOG.warning("实时订阅异常 %s", type(error).__name__)
        if media is not None:
            await media.close({"denied": 4403, "overload": _OVERLOAD}.get(reason, 1013))
        elif self._allowed(session):
            try:
                await _send(session.ws, op="error", id=data["id"], reason=reason)
            except (OSError, ConnectionClosed):
                await session.ws.close(1013)

    async def _request(self, session: Session, data: Message, media: ServerConnection | None = None) -> None:
        """逐次核对版本、用途、配对范围和并发上限，拒绝多余字段。"""
        key, op = data.get("id"), data["op"]
        if not self._allowed(session) or not isinstance(key, str) or not _ID.fullmatch(key):
            raise PermissionError
        if media is None and op == "close" and data.keys() == {"op", "id"}:
            if key in session.jobs:
                session.jobs[key].cancel()
                session.tracking.pop(key, None)
            return
        if media is None and op == "focus" and data.keys() == {"op", "id", "active"}:
            if key in session.focus and isinstance(data["active"], bool):
                session.focus[key] = data["active"]
            return
        target = {"op", "id", "channel", "version"}
        if media is not None:
            if op == "jpeg":
                if (data.keys() != target | {"control", "active", "analysis"}
                        or type(data["analysis"]) is not bool or data["analysis"] and not session.grant.analyze):
                    raise PermissionError
            elif op != "media" or data.keys() - {"active"} != target | {"control"}:
                raise PermissionError
        elif op == "offer":
            if data.keys() - {"active"} != target | {"sdp"} or not isinstance(data["sdp"], str):
                raise PermissionError
        elif op == "tracks":
            if (data.keys() != target | {"stream"} or not session.grant.analyze
                    or not isinstance(data["stream"], str) or not _ID.fullmatch(data["stream"])
                    or data["stream"] == key):
                raise PermissionError
        elif op == "heat":
            if (data.keys() != target | {"metric", "period"} or not session.grant.heat
                    or data["metric"] not in ("dwell", "passages") or data["period"] not in ("5m", "15m", "1h", "today")):
                raise PermissionError
        else:
            raise PermissionError
        name = data["channel"]
        if (key in session.jobs or not isinstance(data.get("active", False), bool)
                or not isinstance(name, str) or name not in session.grant.channels):
            raise PermissionError
        channel = self.bridge.plan.channels[name]
        if op == "heat" and not channel.heatmap:
            raise PermissionError
        if data["version"] != channel.version:
            if media is not None:
                await media.close(4409)
            else:
                await _send(session.ws, op="error", id=key, reason="changed")
            return
        if op == "heat" and data["period"] != "5m":
            # 已加载旧页面的用户可能切换旧时段，此时只拒绝该热层。
            await _send(session.ws, op="error", id=key, reason="unavailable")
            return
        full = len(session.jobs) - len(session.tracking) >= 6
        if op == "tracks":
            full = len(session.tracking) >= 4 or data["stream"] in session.tracking.values()
        if full:
            if media is not None:
                await media.close(_OVERLOAD)
            else:
                await _send(session.ws, op="error", id=key, reason="overload")
            return
        if op == "tracks":
            session.tracking[key] = data["stream"]
        else:
            session.focus[key] = data.get("active", False)
        job = asyncio.create_task(self._run(session, data, channel, media))
        session.jobs[key] = job

        def release(task: asyncio.Task[None]) -> None:
            """在任务首次调度前即取消也要释放并发名额。"""
            session.jobs.pop(key, None)
            session.focus.pop(key, None)
            session.tracking.pop(key, None)

        job.add_done_callback(release)
        if media is not None:
            try:
                await asyncio.shield(job)
            except asyncio.CancelledError:
                await media.close(4401 if session.closed else 1000)

    async def handle(self, ws: ServerConnection) -> None:
        """核验实际 Host、来源和首消息。每个兼容视频连接必须绑定仍在活动的同一浏览器。"""
        try:
            if (ws.request is None or ws.request.headers.get_all("Host") != [self.access.host]
                    or ws.request.path not in ("/api/monitor/live", "/api/monitor/media")
                    or not self.bridge.authorized()):
                raise PermissionError
            proof = self.access.proof(ws.request.headers.get_all("Cookie"))
            first = _parse(await asyncio.wait_for(ws.recv(), 3))
            if ws.request.path == "/api/monitor/media":
                session = self.sessions.get(first.get("control", ""))
                if not session or session.grant.proof != proof or not self._allowed(session):
                    raise PermissionError
                await self._request(session, first, ws)
                return
            if first.keys() != {"op", "ticket"} or first["op"] != "auth":
                raise PermissionError
            if len(self.sessions) >= 12:
                await ws.close(_OVERLOAD)
                return
            session = Session(ws, self.access.redeem(proof, first["ticket"]))
            self.sessions[session.key] = session
            if self.status is None:
                self.status = asyncio.create_task(self._watch_status())
            try:
                await _send(ws, op="ready", id=session.key)
                start, count = time.monotonic(), 0
                async for raw in ws:
                    if time.monotonic() - start >= 1:
                        start, count = time.monotonic(), 0
                    count += 1
                    if count > 32:
                        raise PermissionError
                    await self._request(session, _parse(raw))
            except (ValueError, TypeError, PermissionError, RecursionError):
                await session.stop(4403)
            finally:
                self.sessions.pop(session.key, None)
                if not self.sessions and self.status:
                    status, self.status = self.status, None
                    self.state = None
                    status.cancel()
                    await asyncio.gather(status, return_exceptions=True)
                await session.stop(1000)
        except (ValueError, TypeError, PermissionError, RecursionError):
            await ws.close(4403)
        except (OSError, ConnectionClosed, sqlite3.Error):
            await ws.close(1013)
