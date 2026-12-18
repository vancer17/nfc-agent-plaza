"""M4 已验证控制通道。此层不接收 MQTT 客户端或凭据，也没有重新拨号的入口。"""

import asyncio
import re
import time
from collections.abc import Awaitable, Callable

from plaza_rtc import ControlPeer, DirectError

from .control_protocol import ControlCodec, Frame, Heartbeat
from .enrollment import canonical
from .negotiation import Negotiation


def require(body: dict[str, object], expected: dict[str, object]) -> None:
    """精确核对整个消息体，禁止额外参数和布尔值冒充整数。

    :param body: 对端提交的参数。
    :param expected: 本地允许的全部参数。
    """
    if canonical(body) != canonical(expected):
        raise DirectError("arguments")


class ControlSession:
    """有界单读者，心跳独立于业务。试验端一次只发一个前台请求。"""

    def __init__(
        self, peer: ControlPeer, exchange: Negotiation, *, watch: bool
    ) -> None:
        """在已核对 READY 的同一条连接上建立会话。

        :param peer: M4 专用控制连接。
        :param exchange: 已完成的 M3 身份及本轮摘要。
        :param watch: 本地是否显式批准合成视频试验。
        """
        self.peer = peer
        self.binding = exchange.binding
        self.requester = exchange.requester
        grant = exchange.grant
        self.action = grant.action
        self._codec = ControlCodec(self.binding, grant, self.requester, watch=watch)
        self._incoming = asyncio.Queue[Frame](maxsize=4)
        self._heartbeat = Heartbeat()
        self._ending = asyncio.Event()
        self._confirmed = asyncio.Event()
        self._expect_close = False
        self._closed = asyncio.Event()

    @property
    def heartbeats(self) -> int:
        """仅统计对端有效答复本端新挑战的次数。"""
        return self._heartbeat.verified

    def send(
        self, op: str, body: dict[str, object], *, response: Frame | None = None
    ) -> None:
        """在实际发送点复核授权和请求剩余时间。

        :param op: 预定义操作。
        :param body: 当前操作的固定参数。
        :param response: 应答对应的原请求。
        """
        if op == "finish":
            self._ending.set()
        self.peer.send_control(self._codec.encode(op, body, response=response))

    async def receive(self, op: str, *, reply: int = 0, deadline: int = 0) -> Frame:
        """取出恰好下一步的消息，出队时再次检查授权、关联和时限。

        :param op: 当前步骤唯一可接受的操作。
        :param reply: 等待中的请求编号，零为主动消息。
        :param deadline: 原始请求的绝对截止毫秒。
        """
        async with asyncio.timeout(self._codec.budget(op)):
            frame = await self._incoming.get()
        self.peer.check_control()
        frame.check_time()
        if frame.op != op or frame.reply != reply or (reply and frame.until > deadline):
            raise DirectError("correlation")
        return frame

    async def request(self, op: str, body: dict[str, object]) -> dict[str, object]:
        """串行请求，双向心跳不会占用前台请求名额。

        :param op: 已授权的操作。
        :param body: 当前操作参数。
        """
        async with asyncio.timeout(self._codec.budget(op)):
            self.send(op, body)
            frame = await self.receive(
                op, reply=self._codec.sent, deadline=self._codec.deadline
            )
            return frame.body

    async def expect_revocation(self) -> None:
        """仅在本地撤权验收模式等待对方关闭，任何额外交付都算失败。"""
        self._expect_close = True
        self.send("finish", {})
        async with asyncio.timeout(3):
            await self._closed.wait()

    async def _read(self) -> None:
        """及时应答对方的挑战，不把任何其他消息当作保活确认。"""
        while True:
            try:
                text = await self.peer.receive_control()
            except DirectError as exc:
                if not self._expect_close or exc.stage != "closed":
                    raise
                self._closed.set()
                return
            frame = self._codec.decode(text)
            if frame.op in {"ping", "pong"}:
                nonce = frame.body.get("nonce")
                if not isinstance(nonce, str) or not re.fullmatch(
                    "[a-f0-9]{32}", nonce
                ):
                    raise DirectError("heartbeat")
                require(frame.body, {"nonce": nonce})
                if frame.op == "pong":
                    self._heartbeat.accept(frame.reply, nonce, time.monotonic())
                    self._confirmed.set()
                elif not self._ending.is_set():
                    self.send("pong", frame.body, response=frame)
                continue
            if self._expect_close:
                raise DirectError("revocation")
            if self._incoming.full():
                raise DirectError("control_backpressure")
            self._incoming.put_nowait(frame)
            if frame.op == "finish":
                self._ending.set()
                return

    async def _guard(self) -> None:
        """空闲期也独立检查本地撤权、实际路径及单向静默。"""
        while not self._ending.is_set():
            self.peer.check_control()
            nonce = self._heartbeat.tick(time.monotonic(), self._codec.sent + 1)
            if nonce:
                self.send("ping", {"nonce": nonce})
            try:
                await asyncio.wait_for(self._ending.wait(), 0.2)
            except TimeoutError:
                pass

    async def idle(self) -> None:
        """等待本轮结束或失联。空闲试验只允许由读任务处理双向心跳。"""
        await self._incoming.get()
        raise DirectError("operation")

    async def run(
        self,
        options: dict[str, object],
        execute: Callable[[], Awaitable[None]],
        *,
        limit: float = 510,
    ) -> None:
        """先核实两端试验范围和首对心跳，任务任一失败即取消其余任务。

        :param options: 双方均在本机明确选择的试验参数。
        :param execute: 执行业务及结束握手的本端操作。
        :param limit: 本地试验剩余秒数，对端不能延长。
        """
        self.send("open", options)
        tasks = [
            asyncio.create_task(self._read()),
            asyncio.create_task(self._guard()),
            asyncio.create_task(self._start(options, execute)),
        ]
        try:
            async with asyncio.timeout(limit):
                await asyncio.gather(*tasks)
        except TimeoutError:
            raise DirectError("control_timeout") from None
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)

    async def _start(
        self, options: dict[str, object], execute: Callable[[], Awaitable[None]]
    ) -> None:
        """防止收到业务帧后才发现对端试验开关不一致。

        :param options: 本地试验参数。
        :param execute: 已选择的验证流程。
        """
        require((await self.receive("open")).body, options)
        async with asyncio.timeout(3):
            await self._confirmed.wait()
        await execute()
