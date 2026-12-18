"""工作台同源控制与兼容视频网关。只监听 Caddy 代理的私有 Unix 套接字。"""

import asyncio
import json
import logging
import re
import secrets
import sqlite3
import time
from dataclasses import dataclass, field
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

from camera_edge.operations import read_state
from traffic.config import Channel

from .access import Access, Grant
from .bridge import Reply, _unique
from .rtc import publish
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
        self.state: dict[str, bool] | None = None
        self.next_status = 0.
        self.status: asyncio.Task[None] | None = None

    def _allowed(self, session: Session) -> bool:
        """帧级检查不打开文件或数据库，后台统一撤销失效计划。"""
        return not session.closed and self.access.valid(session.grant)

    async def poll(self) -> None:
        """配对库外部提交触发关联撤权。P0 在线状态变化时只通知相关客户端刷新目录。"""
        denied = self.access.revoked({s.grant for s in self.sessions.values()})
        if denied:
            await asyncio.gather(*(s.stop(4401) for s in self.sessions.values() if s.grant in denied))
        if (self.sessions and time.monotonic() >= self.next_status
                and (self.status is None or self.status.done())):
            self.next_status = time.monotonic() + 2
            self.status = asyncio.create_task(self._refresh())
        if self.bucket != int((time.time() - 1.2) // 5):
            self.cache.clear()

    async def _refresh(self) -> None:
        """状态检查和慢连接不延误授权轮询。"""
        listing = await asyncio.to_thread(self.bridge._list)
        rows = listing.meta["channels"]
        if not isinstance(rows, list):
            return
        state = {item["id"]: item["online"] for item in rows}
        if self.state is not None and self.state != state:
            changed = {key for key in state if self.state.get(key) != state[key]}
            await asyncio.gather(*(_send(s.ws, op="refresh") for s in self.sessions.values()
                                   if s.grant.channels & changed), return_exceptions=True)
        self.state = state

    async def close(self) -> None:
        """计划结束或主动停止时回收全部视频连接和授权句柄。"""
        if self.status is not None:
            self.status.cancel()
            await asyncio.gather(self.status, return_exceptions=True)
        await asyncio.gather(*(s.stop(4409) for s in self.sessions.values()))
        self.access.close()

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

    async def _run(self, session: Session, data: Message, channel: Channel, media: ServerConnection | None) -> None:
        """单个协商失败只回退相应窗口，日志不打印提议、地址、凭据或帧数据。"""
        reason = "unavailable"
        try:
            if data["op"] == "heat":
                await self._heat(session, data)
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
            return
        if media is None and op == "focus" and data.keys() == {"op", "id", "active"}:
            if key in session.focus and isinstance(data["active"], bool):
                session.focus[key] = data["active"]
            return
        target = {"op", "id", "channel", "version"}
        if media is not None:
            if op != "media" or data.keys() - {"active"} != target | {"control"}:
                raise PermissionError
        elif op == "offer":
            if data.keys() - {"active"} != target | {"sdp"} or not isinstance(data["sdp"], str):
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
        if len(session.jobs) >= 6:
            if media is not None:
                await media.close(_OVERLOAD)
            else:
                await _send(session.ws, op="error", id=key, reason="overload")
            return
        session.focus[key] = data.get("active", False)
        job = asyncio.create_task(self._run(session, data, channel, media))
        session.jobs[key] = job

        def release(task: asyncio.Task[None]) -> None:
            """在任务首次调度前即取消也要释放并发名额。"""
            session.jobs.pop(key, None)
            session.focus.pop(key, None)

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
                await session.stop(1000)
        except (ValueError, TypeError, PermissionError, RecursionError):
            await ws.close(4403)
        except (OSError, ConnectionClosed, sqlite3.Error):
            await ws.close(1013)
