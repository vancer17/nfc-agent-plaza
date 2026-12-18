"""M6 单节点信令调度。所有待恢复关系共享一个 MQTT 客户端、一份秒级发布预算。

收件先由传输层分流和去重。只有通过 M2/M5 的身份、授权、挑战和动作校验后
才能推进对应的协商，错误包不重置总截止时间。
"""

import asyncio
import time
from collections.abc import Callable
from contextlib import ExitStack
from dataclasses import replace

from plaza_rtc import ControlPeer, DirectError

from .credentials import Account
from .fairness import PublishPacer
from .multiplex import Multiplex
from .negotiation import Negotiation
from .signals import Signal
from .transport import Failure, Route


class Node:
    """一个门店或一个总部。订阅变更和发送共用互斥锁，避免读改写覆盖。"""

    def __init__(
        self,
        index: int,
        route: Route,
        account: Account,
        jobs: dict[int, Negotiation],
        *,
        aggregate: bool,
        standby: dict[str, str],
    ) -> None:
        """将本轮授权映射绑定到本地连接。

        :param index: 零为总部，其余为门店匿名序号。
        :param route: 本机预选的可信路由。
        :param account: 本机独立的登录凭据。
        :param jobs: 按门店编号索引的本轮协商。
        :param aggregate: 是否允许本轮临时扩大订阅。
        :param standby: 仅用于双账号切换复核的已确认关系，收到首个合法回应时取消。
        """
        self.index = index
        self._sender = account.username
        self._standby = standby
        self.jobs = jobs
        self.mqtt = Multiplex(route, account, aggregate_allowed=aggregate)
        self._routes = {job.tag: job.peer.username for job in jobs.values()}
        if len(self._routes) != len(jobs):
            raise ValueError("关系标签冲突")
        self._out = asyncio.Lock()
        self._pacer = PublishPacer()
        self._inbox = {tag: asyncio.Queue[Signal](maxsize=8) for tag in self._routes}
        self._stack = ExitStack()
        self.invalid = 0

    async def _io[T](self, action: Callable[[], T]) -> T:
        """取消时先等有界的线程调用结束，禁止建连线程在清理后重新挂入。

        :param action: 本端的阻塞式 MQTT 操作。
        """
        pending = asyncio.create_task(asyncio.to_thread(action))
        try:
            return await asyncio.shield(pending)
        except asyncio.CancelledError:
            await pending
            raise

    async def open(self) -> None:
        """先精确订阅首批关系，再模拟同一轮追加恢复需求。"""

        def connect() -> None:
            """在工作线程等待 CONNACK 及全部 SUBACK。"""
            self._stack.enter_context(self.mqtt)
            routes = self._standby | self._routes
            if len(routes) > 8:
                self.mqtt.configure(dict(list(routes.items())[:8]))
            self.mqtt.configure(routes)

        await self._io(connect)

    async def close(self) -> None:
        """可重复收尾，含仅完成部分订阅的情况。"""
        await self._io(self._stack.close)

    async def retire(self, job: Negotiation) -> bool:
        """已连通的关系立即退出待办集，最后一条由调用方安排空闲释放。

        :param job: 已通过双端 READY 的协商。
        :return: 本地是否已无其他待办。
        """
        async with self._out:
            del self._routes[job.tag]
            del self._inbox[job.tag]
            await self._io(lambda: self.mqtt.configure(self._routes.copy()))
            return not self._routes

    async def _send(self, packet: Signal) -> None:
        """每个节点独立整形，PUBACK 失败同样消耗配额。

        :param packet: 已密封的消息或隔离实验的拒收样本。
        """
        async with self._out:
            while delay := self._pacer.delay(time.monotonic()):
                await asyncio.sleep(delay)
            self._pacer.record(time.monotonic())
            await self._io(lambda: self.mqtt.send(packet))

    async def inject_routes(self, other_tag: str, unknown: str) -> None:
        """仅供隔离试验，以本机身份对同一测试总部发送两个不匹配的标签。

        :param other_tag: 同次试验的另一门店标签。
        :param unknown: 随机未授权标签。
        """
        target = next(iter(self._routes.values()))
        await self._io(
            lambda: self.mqtt.configure(
                {**self._routes, unknown: target, other_tag: target}
            )
        )
        for tag in (unknown, other_tag):
            await self._send(
                Signal(
                    self._sender,
                    target,
                    tag,
                    unknown,
                    b"e30..AAAAAAAAAAAAAAAA.AAAA.AAAAAAAAAAAAAAAAAAAAAA",
                )
            )
        await self._io(lambda: self.mqtt.configure(self._routes.copy()))

    async def _first(self, packet: Signal, corrupt: bool) -> None:
        """隔离实验中先发送篡改密文和重复副本，再投递同一关联号的正确消息。

        :param packet: 本门店的首个真实问候或回应。
        :param corrupt: 仅在临时 Broker 注入反例。
        """
        if corrupt:
            pieces = packet.ciphertext.split(b".")
            pieces[3] = (b"A" if pieces[3][:1] != b"A" else b"B") + pieces[3][1:]
            damaged = replace(packet, ciphertext=b".".join(pieces))
            await self._send(damaged)
            await self._send(damaged)
        await self._send(packet)

    async def _receive(self, tag: str) -> Signal:
        """单事件循环内非阻塞分发，不为每个等待者常驻一个工作线程。

        :param tag: 调用者已获准的关系标签。
        """
        inbox = self._inbox[tag]
        while inbox.empty():
            try:
                incoming = self.mqtt.receive(0.0)
            except Failure as exc:
                if str(exc) != "timeout_signal":
                    raise
                await asyncio.sleep(0.01)
                continue
            queue = self._inbox.get(incoming.tag)
            if queue is not None and not queue.full():
                queue.put_nowait(incoming)
            else:
                self.invalid += 1
        return inbox.get_nowait()

    async def _expect[T](self, job: Negotiation, verify: Callable[[Signal], T]) -> T:
        """每步只接受一次经过验证的状态迁移，丢弃错误代次或无效签名。

        :param job: 已获准的本轮协商。
        :param verify: 当前状态的专用校验。
        """
        for _ in range(8):
            packet = await self._receive(job.tag)
            try:
                verified = verify(packet)
            except ValueError:
                job.check()
                self.invalid += 1
                continue
            if self._standby:
                # 本次云端复核只协商一条，首个问候经聚合收到后收窄。
                self._standby.clear()
                await self._io(lambda: self.mqtt.configure(self._routes.copy()))
            return verified
        raise DirectError("signal_rejected")

    async def negotiate(
        self, job: Negotiation, peer: ControlPeer, *, corrupt: bool
    ) -> str:
        """复用 M5 角色与挑战，单次恢复预算覆盖排队和信令寿命。

        :param job: 唯一的一轮本端协商。
        :param peer: 具有持续撤权检查的控制端点。
        :param corrupt: 是否注入本地完整性反例。
        :return: 实际连通的候选对类型。
        """
        if job.leader:
            await self._first(job.hello(), corrupt)
            await self._expect(job, job.contact)
            await self._send(job.describe(await peer.offer()))
            await peer.accept(await self._expect(job, job.accept))
        else:
            await self._first(await self._expect(job, job.welcome), corrupt)
            remote = await self._expect(job, job.accept)
            await self._send(job.describe(await peer.answer(remote)))
        return await peer.ready(job.binding)
