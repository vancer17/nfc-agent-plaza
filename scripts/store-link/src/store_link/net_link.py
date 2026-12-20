"""P2-R1 有序双向控制通道。每一代连接都有唯一的协商绑定和独立心跳。

本层处理传输时效、乱序、身份和网络变化。业务操作、请求关联和可变的
单向授权由工作台互联服务执行，静态的配对凭证不能代替业务授权。
"""

import asyncio
import logging
import re
import time
from contextlib import ExitStack

from plaza_mqtt import ControlCodec, Frame, Heartbeat, Negotiation, SignalSession
from plaza_rtc import ControlPeer, DirectError


class _Envelope(ControlCodec):
    """仅保留 M4 心跳和 R1 消息，禁止试验应用帧与媒体控制。"""

    def budget(self, op: str) -> int:
        """限制消息在传输层的存活时长，业务截止由应用层再次约束。

        :param op: 传输操作。
        """
        if op == "message":
            return 3
        if op in {"ping", "pong"}:
            return super().budget(op)
        raise DirectError("operation")

    def _check(self, op: str, reply: int, requester: bool) -> None:
        """两个方向均可发送独立消息，传输层只为心跳保留响应字段。

        :param op: 已核对的传输操作。
        :param reply: 待确认的心跳序号或零。
        :param requester: 本帧的发送者是否是接收方 B。
        """
        if op == "message":
            if reply:
                raise DirectError("correlation")
            return
        super()._check(op, reply, requester)


class Link:
    """单个已验证的直连。唯一接收任务同时维护双向心跳和异步断线通知。"""

    def __init__(
        self,
        peer: ControlPeer,
        job: Negotiation,
        path: str,
        signal: SignalSession,
        stack: ExitStack,
    ) -> None:
        """接管已完成 READY 的 Peer 和等待释放的信令会话。

        :param peer: 绑定本轮授权与实际候选的控制通道。
        :param job: 当前一代握手的授权上下文。
        :param path: 实际选中路径的类型及地址族，不含地址。
        :param signal: 仅用于检查本轮 MQTT 释放状态。
        :param stack: 订阅成功后本轮信令资源的独占所有权。
        """
        self.path = path
        self._peer = peer
        self._codec = _Envelope(job.binding, job.grant, job.requester, watch=False)
        self._heartbeat = Heartbeat()
        self._signal = signal
        self._inbox = asyncio.Queue[Frame | None](maxsize=4)
        self._stop = asyncio.Event()
        self._reason = "closed"
        self._release = asyncio.create_task(self._release_signal(stack))
        self._runner = asyncio.create_task(self._serve())

    @property
    def signal_released(self) -> bool:
        """确认本地已无此 MQTT 连接和订阅。"""
        return self._signal.released

    @property
    def heartbeats(self) -> int:
        """返回本轮成功核实的心跳次数，不包含收到的其他业务消息。"""
        return self._heartbeat.verified

    async def _release_signal(self, stack: ExitStack) -> None:
        """直连就绪后保留三秒退场窗口，提前停用时立即释放。

        :param stack: 待关闭的 MQTT 会话。
        """
        try:
            await asyncio.wait_for(self._stop.wait(), 3)
        except TimeoutError:
            pass
        await asyncio.to_thread(stack.close)

    def _check(self) -> None:
        """任何新投递都要确认本轮尚未关闭且当前账户、配对、实际路径仍有效。"""
        if self._stop.is_set():
            raise DirectError(self._reason)
        self._peer.check_control()

    async def send(self, body: dict[str, object]) -> None:
        """在同一事件循环内检查并发送，不跨异步等待排队或自动重放。

        :param body: 已通过上层操作和授权核验的消息。
        """
        self._check()
        self._peer.send_control(self._codec.encode("message", body))

    async def receive(self) -> dict[str, object]:
        """交付一条仍有效的应用消息，失联时停止投递所有排队结果。"""
        self._check()
        frame = await self._inbox.get()
        self._check()
        if frame is None:
            raise DirectError(self._reason)
        frame.check_time()
        return frame.body

    def _accept(self, frame: Frame) -> None:
        """立即处理心跳，业务队列满时拒绝继续交付。

        :param frame: 已绑定本轮方向、序号和时限的有序消息。
        """
        if frame.op == "message":
            if self._inbox.full():
                raise DirectError("control_backpressure")
            self._inbox.put_nowait(frame)
            return
        nonce = frame.body.get("nonce")
        if (
            len(frame.body) != 1
            or not isinstance(nonce, str)
            or not re.fullmatch("[a-f0-9]{32}", nonce)
        ):
            raise DirectError("heartbeat")
        if frame.op == "pong":
            self._heartbeat.accept(frame.reply, nonce, time.monotonic())
        else:
            self._peer.send_control(
                self._codec.encode("pong", frame.body, response=frame)
            )

    async def _serve(self) -> None:
        """周期复核授权和连接，心跳独立于前台查询。失败唤醒等待者并回收两条网络连接。"""
        try:
            while not self._stop.is_set():
                nonce = self._heartbeat.tick(time.monotonic(), self._codec.sent + 1)
                if nonce:
                    self._peer.send_control(
                        self._codec.encode("ping", {"nonce": nonce})
                    )
                try:
                    async with asyncio.timeout(0.25):
                        text = await self._peer.receive_control()
                except TimeoutError:
                    continue
                self._check()
                self._accept(self._codec.decode(text))
        except DirectError as error:
            self._reason = error.stage
        except Exception as exc:  # noqa: BLE001  异步通道的最终边界仅记录类型，禁止泄露协商原文。
            self._reason = "protocol"
            logging.getLogger(__name__).error("互联控制连接异常 %s", type(exc).__name__)
        finally:
            self._stop.set()
            while not self._inbox.empty():
                self._inbox.get_nowait()
            self._inbox.put_nowait(None)
            await asyncio.gather(self._peer.close(), self._release)

    async def close(self) -> None:
        """终止当前代次并清空尚未交付的结果，等待 MQTT、ICE 和 DTLS 全部退出。"""
        self._stop.set()
        await asyncio.shield(self._runner)
