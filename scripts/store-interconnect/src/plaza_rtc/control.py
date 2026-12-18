"""M4 复用直连握手，通过唯一的有序数据通道传输有界控制帧。

本层只校验连接、授权、帧边界和收尾顺序。消息语义与存活时限由上层处理。
"""

import asyncio
from collections.abc import Callable
from ipaddress import ip_address
from typing import TypeGuard

from aioice.ice import get_host_addresses
from aiortc.exceptions import InvalidStateError

from .peer import _VerifiedPeer
from .policy import DirectError

_FRAME_LIMIT = 64 * 1024  # 不超过协商的单条 SCTP 消息上限。
_SEND_LIMIT = 4 * _FRAME_LIMIT  # 同步发送积压超过四条最大帧时拒绝继续排队。
_FIN = "\x1eFIN"  # 有序流的结束标记，普通帧仅允许可打印文本。


def _valid(value: str | bytes) -> TypeGuard[str]:
    """只接受非空且可按单字节计量的控制消息。

    :param value: 即将投递给对端或应用的帧。
    """
    return (
        isinstance(value, str)
        and 0 < len(value) <= _FRAME_LIMIT
        and value.isascii()
        and value.isprintable()
    )


class ControlPeer(_VerifiedPeer):
    """双向核验后开放单读者控制通道，每次交付都重新校验授权与实际路径。"""

    _queue_size = 16  # 队列最多缓存 1 MiB 控制数据。

    def __init__(
        self,
        stun: str | None = None,
        lab: bool = False,
        *,
        authorize: Callable[[], None] | None = None,
        monitor_addresses: bool = False,
    ) -> None:
        """初始化单轮控制会话及有序结束信号。

        :param stun: 受信配置中的单个 STUN 服务。
        :param lab: 是否限制为隔离测试网卡。
        :param authorize: 本机授权检查回调，失效时抛出异常。
        :param monitor_addresses: M5 在地址变化时结束旧连接并重新收集候选。
        """
        super().__init__(stun, lab, authorize=authorize)
        self._monitor_addresses = monitor_addresses
        self._ended = asyncio.Event()
        self._remote_fin = False
        self._closing = False
        self._reading = False
        self._error: str | None = None

    @property
    def video_tracks(self) -> int:
        """按当前连接实际协商的收发器统计视频轨数。"""
        if not self._pc:
            return 0
        return sum(item.kind == "video" for item in self._pc.getTransceivers())

    def _finish(self) -> None:
        """断开时同时唤醒业务接收与结束等待。"""
        self._ended.set()
        super()._finish()

    def _receive(self, value: str | bytes) -> None:
        """前两帧严格交由握手校验，随后按 SCTP 顺序缓存业务帧与结束信号。

        :param value: 数据通道收到的单条消息。
        """
        if self._closed.is_set():
            return
        if self._received < self._inbound_limit:
            super()._receive(value)
            return
        if not self._remote_fin and value == _FIN:
            self._remote_fin = True
            self._ended.set()
            if self._reading and self._messages.empty():
                self._messages.put_nowait(None)
            return
        if self._closing or self._remote_fin or not _valid(value):
            self._error = "control_frame"
        elif self._messages.full():
            self._error = "control_backpressure"
        else:
            self._messages.put_nowait(value)
            return
        self._failed = True
        self._finish()
        self._channel.close()

    def check_control(self) -> None:
        """检查控制会话，授权或实际路径失效后禁止恢复本轮连接。"""
        if self._error:
            raise DirectError(self._error)
        if self._closed.is_set() or self._closing:
            raise DirectError("closed")
        if not self._ready:
            raise DirectError("state")
        if self._channel.readyState != "open":
            raise DirectError("closed")
        try:
            self._check_access()
            if self._monitor_addresses:
                try:
                    own = {
                        str(ip_address(host))
                        for host in get_host_addresses(use_ipv4=True, use_ipv6=True)
                    }
                except (ValueError, OSError):
                    raise DirectError("network") from None
                if own != self._own:
                    raise DirectError("network")
            self._ensure()
        except DirectError as exc:
            self._error = exc.stage
            self._finish()
            self._channel.close()
            raise

    def _write(self, text: str) -> None:
        """在已校验的连接上限制发送队列，禁止业务在对端结束后继续写入。

        :param text: 合规的业务消息或本层结束标记。
        """
        if self._remote_fin and text != _FIN:
            raise DirectError("closed")
        if self._channel.bufferedAmount + len(text) > _SEND_LIMIT:
            raise DirectError("control_backpressure")
        try:
            self._channel.send(text)
        except InvalidStateError:
            raise DirectError("closed") from None

    def send_control(self, text: str) -> None:
        """向直连对端发送一帧，不隐式重试或丢弃积压。

        :param text: 不超过 64 KiB 的可打印 ASCII 文本。
        """
        self.check_control()
        if not _valid(text):
            raise DirectError("control_frame")
        self._write(text)

    async def receive_control(self) -> str:
        """按序交付下一帧，在阻塞等待之后重新检查连接及授权。"""
        self.check_control()
        if self._reading:
            raise DirectError("state")
        if self._remote_fin and self._messages.empty():
            raise DirectError("closed")
        self._reading = True
        try:
            value = await self._messages.get()
            self.check_control()
            if value is None:
                raise DirectError("closed")
            return value
        finally:
            self._reading = False

    async def finish_control(self) -> None:
        """应用结束握手后交换有序结束标记，等待 SCTP 流重置完成再释放连接。"""
        self.check_control()
        if self._reading or not self._messages.empty():
            raise DirectError("state")
        self._closing = True
        try:
            async with asyncio.timeout(3):
                self._write(_FIN)
                await self._ended.wait()
                if not self._remote_fin:
                    raise DirectError(self._error or "closed")
                self._channel.close()
                await self._closed.wait()
                if self._failed:
                    raise DirectError(self._error or "closed")
                self._check_access()
        except TimeoutError:
            raise DirectError("control_close") from None
        finally:
            await self.close()
