"""R1 短时信令。只为已配对关系订阅精确主题，只投递双方签名和加密的握手。

同步 Paho 操作由有界的网络线程执行，取消也必须等待进行中的操作释放所有权。
"""

import asyncio
import time
from collections.abc import Callable
from contextlib import ExitStack, suppress

from plaza_mqtt import Failure, Negotiation, PublishPacer, Signal, SignalSession
from plaza_rtc import ControlPeer, DirectError


async def blocking[T](action: Callable[[], T]) -> T:
    """避免任务已退出而 Paho 连接线程仍在后台重新建立会话。

    :param action: 本轮独占的同步网络操作。
    """
    pending = asyncio.create_task(asyncio.to_thread(action))
    try:
        return await asyncio.shield(pending)
    except asyncio.CancelledError:
        await asyncio.gather(pending, return_exceptions=True)
        raise


class Handshake:
    """每次拨号都生成全新的协商证明，禁止重用旧候选和旧描述。"""

    def __init__(
        self,
        job: Negotiation,
        signal: SignalSession,
        pacer: PublishPacer,
        answer_status: Callable[[Signal], Signal] | None,
        waiting: Callable[[], None],
    ) -> None:
        """绑定本轮接收方向与整个节点共用的发布限额。

        :param job: 双端签名校验器。
        :param signal: 仅允许当前关系主题的 MQTT 会话。
        :param pacer: 同一事件循环内所有连接共用的限速器。
        :param waiting: 已确认订阅但等不到对端时更新本机状态。
        :param answer_status: 仅来源端可用的最终配对回执恢复处理器。
        """
        self._waiting = waiting
        self._answer_status = answer_status
        self._job = job
        self._mqtt = signal
        self._pacer = pacer

    async def _send(self, packet: Signal) -> None:
        """同时满足节点配额和当前授权后投递。

        :param packet: 确认目标身份后的密文。
        """
        while delay := self._pacer.delay(time.monotonic()):
            await asyncio.sleep(delay)
        self._job.check()
        self._pacer.record(time.monotonic())
        await blocking(lambda: self._mqtt.send(packet))

    async def _expect[T](
        self, verify: Callable[[Signal], T], seconds: float = 15, *, offer: bool = False
    ) -> T:
        """按单调时钟限制步骤总时长，错误投递不延长时限。

        :param verify: 当前阶段唯一允许的报文检查。
        :param seconds: 本地剩余接触或协商秒数。
        :param offer: 等待 Offer 时允许对相同挑战的问候重发证明。
        """
        until = time.monotonic() + seconds
        invalid = 0
        while (left := until - time.monotonic()) > 0:
            self._job.check()
            try:
                packet = await blocking(lambda: self._mqtt.receive(min(0.4, left)))
            except Failure as error:
                if str(error) == "timeout_signal":
                    continue
                raise
            try:
                return verify(packet)
            except ValueError:
                self._job.check()
                invalid += 1
                if invalid >= 16:
                    raise DirectError("signal_rejected") from None
                if self._answer_status and not self._job.requester:
                    with suppress(ValueError):
                        await self._send(self._answer_status(packet))
                        continue
                if offer:
                    with suppress(ValueError):
                        await self._send(self._job.welcome(packet))
        raise Failure("timeout_signal")

    async def _meet(self, remaining: Callable[[], float]) -> None:
        """按固定身份选出唯一 Offer 端，等对方完成订阅。

        :param remaining: 当前相遇窗口允许继续监听的秒数。
        """
        job = self._job
        next_send = 0.0
        first = True
        report_after = time.monotonic() + 2
        while (seconds := remaining()) > 0:
            if job.leader and time.monotonic() >= next_send:
                next_send = time.monotonic() + 2
                try:
                    await self._send(job.hello())
                except Failure as error:
                    if str(error) != "signal_no_subscribers":
                        raise
                    if first:
                        next_send = time.monotonic() + 0.4
                first = False
            try:
                if job.leader:
                    await self._expect(job.contact, min(seconds, 0.4))
                else:
                    await self._send(await self._expect(job.welcome, min(seconds, 0.4)))
                return
            except Failure as error:
                if str(error) != "timeout_signal":
                    raise
                if time.monotonic() >= report_after:
                    self._waiting()
        raise DirectError("window")

    async def run(
        self, stack: ExitStack, peer: ControlPeer, remaining: Callable[[], float]
    ) -> str:
        """核验精确 SUBACK、签名协商、ICE 实际路径、DTLS 指纹和双端 READY。

        :param stack: 由连接持有，提前退出时负责回收信令。
        :param peer: 本轮唯一的直连端点。
        :param remaining: 公共窗口的剩余时间，接触后使用单独的协商时限。
        """
        job = self._job
        await blocking(lambda: stack.enter_context(self._mqtt))
        job.check()
        await blocking(lambda: self._mqtt.listen(job.tag, job.peer.username))
        await self._meet(remaining)
        if job.leader:
            await self._send(job.describe(await peer.offer()))
            await peer.accept(await self._expect(job.accept))
        else:
            offer = await self._expect(job.accept, offer=True)
            await self._send(job.describe(await peer.answer(offer)))
        path = await peer.ready(job.binding)
        if peer.video_tracks:
            raise DirectError("protocol")
        return path
