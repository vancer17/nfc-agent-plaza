"""M6 同时恢复试验。门店端各自独立，总部共享一个 MQTT 客户端和两个协商名额。

本地空文件只标记同批起跑、隔离样本注入完毕和两端释放时刻，所有消息只经过
受信 MQTT 或已经核实的控制通道。没有业务接口、视频轨道或自动续期。
"""

import asyncio
import secrets
import time
from hashlib import sha256
from pathlib import Path

from plaza_rtc import ControlPeer, DirectError

from .checks import report
from .control import ControlSession, require
from .control_trial import query_sample
from .credentials import write_file
from .fairness import FairQueue
from .fleet_link import Node
from .negotiation import Negotiation
from .transport import MESSAGE_TTL


def _ms(start: float) -> int:
    """以本地单调时钟计算毫秒差。

    :param start: 本阶段起点。
    """
    return round((time.monotonic() - start) * 1000)


class FleetTrial:
    """单轮受控恢复。任一必测项失败就取消本轮，清理所有端点。"""

    def __init__(self, root: Path, clients: list[Node], *, isolation: bool) -> None:
        """按本机角色初始化起跑和释放计数。

        :param root: 单次试验私有目录。
        :param clients: 单总部或多个独立的门店端点。
        :param isolation: 九家门店隔离验证。
        """
        self._root = root
        self._clients = clients
        self._isolation = isolation
        self._side = "B" if clients[0].index == 0 else "A"
        self._count = sum(len(client.jobs) for client in clients)
        self._active = 0
        self._order = 0
        self._start = 0.0
        self._remaining = len(clients)
        self._released = asyncio.Event()

    async def _barrier(self, name: str) -> None:
        """两进程只同步阶段，不代传任何路由、密文、候选或握手证据。

        :param name: 本地预设的实验阶段。
        """
        other = "A" if self._side == "B" else "B"
        write_file(self._root / f"{self._side}.{name}", b"")
        async with asyncio.timeout(30):
            while not (self._root / f"{other}.{name}").is_file():
                await asyncio.sleep(0.01)

    async def _release(self, client: Node) -> None:
        """最后一条待办处理完三秒后断开，全部断开才允许发送验收查询。

        :param client: 已退出全部订阅的本地客户端。
        """
        await asyncio.sleep(3)
        await client.close()
        if not client.mqtt.released:
            raise DirectError("signal_release")
        report(
            "fleet_release",
            side=self._side,
            index=client.index,
            released=True,
            invalid=client.invalid,
            **client.mqtt.stats(),
        )
        self._remaining -= 1
        if self._remaining == 0:
            report("fleet_released", side=self._side, elapsed_ms=_ms(self._start))
            await self._barrier("released")
            self._released.set()

    async def _serve(
        self, index: int, peer: ControlPeer, job: Negotiation, digest: str
    ) -> None:
        """控制保活不占用 ICE 调度名额，关掉 MQTT 后逐一核实原通道可用。

        :param index: 门店匿名序号。
        :param peer: 通过双端 READY 的端点。
        :param job: 当前授权与协商证明。
        :param digest: 本轮临时对账摘要。
        """
        try:
            session = ControlSession(peer, job, watch=False)

            async def execute() -> None:
                """查询严格限定为一次匿名进店计数，最后双向结束。"""
                await self._released.wait()
                if peer.video_tracks:
                    raise DirectError("idle_video")
                await query_sample(session, index)
                if session.requester:
                    require(await session.request("finish", {}), {})
                else:
                    end = await session.receive("finish")
                    require(end.body, {})
                    session.send("finish", {}, response=end)

            await session.run({"mode": "fleet"}, execute, limit=60)
            await peer.finish_control()
            report("fleet_complete", side=self._side, index=index, session=digest)
        finally:
            await peer.close()

    async def _worker(
        self, client: Node, queue: FairQueue[int], tasks: asyncio.TaskGroup
    ) -> None:
        """按节点出队，占用名额直到握手结束，禁止迟到消息刷新总预算。

        :param client: 本节点唯一信令连接。
        :param queue: 本节点所有待恢复关系。
        :param tasks: 持有本轮控制与释放任务的试验组。
        """
        while queue:
            index = queue.pop()
            job = client.jobs[index]
            self._order += 1
            self._active += 1
            order = self._order if not client.index else 1
            active = self._active if not client.index else 1
            wait = _ms(self._start) if not client.index else 0
            peer = ControlPeer(authorize=job.check, monitor_addresses=True)
            try:
                # 首批问候与排队共用固定签名寿命。超时必须由后续恢复窗口开新代次。
                async with asyncio.timeout_at(self._start + MESSAGE_TTL):
                    path = await client.negotiate(
                        job, peer, corrupt=self._isolation and client.index == 1
                    )
                digest = sha256(
                    ("m6-receipt/" + job.binding).encode("ascii")
                ).hexdigest()[:16]
                report(
                    "fleet_ready",
                    side=self._side,
                    index=index,
                    session=digest,
                    leader=job.leader,
                    path=path,
                    wait_ms=wait,
                    ready_ms=_ms(self._start),
                    order=order,
                    active=active,
                    video_tracks=peer.video_tracks,
                )
                tasks.create_task(self._serve(index, peer, job, digest))
            except BaseException:
                await peer.close()
                raise
            finally:
                self._active -= 1
            if await client.retire(job):
                tasks.create_task(self._release(client))

    async def run(self) -> None:
        """统一起跑，最后一家模拟人工发起，其余模拟同时自动恢复。"""
        began = time.monotonic()
        try:
            async with asyncio.TaskGroup() as opening:
                for client in self._clients:
                    opening.create_task(client.open())
            report(
                "fleet_start",
                side=self._side,
                stores=self._count,
                clients=len(self._clients),
                setup_ms=_ms(began),
            )
            await self._barrier("listening")
            if self._isolation:
                if self._side == "A":
                    await self._clients[0].inject_routes(
                        self._clients[1].jobs[2].tag, secrets.token_hex(16)
                    )
                await self._barrier("injected")
            self._start = time.monotonic()
            async with asyncio.TaskGroup() as tasks:
                for client in self._clients:
                    queue = FairQueue[int]()
                    for index, job in client.jobs.items():
                        queue.put(job.tag, index, user=index == self._count)
                    for _ in range(min(2, len(queue))):
                        tasks.create_task(self._worker(client, queue, tasks))
        finally:
            await asyncio.gather(*(client.close() for client in self._clients))
