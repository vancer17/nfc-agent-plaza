"""P2-R1-M5 交付边界。以真实离线身份、双端授权仓储和 Channel 执行事件流。

仅用队列替代物理链路，以便可重复地扣留一条失效通知、延迟回包或切换连接。
不启动 MQTT、摄像头或现有工作台。
"""

import asyncio
import io
import os
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import AsyncMock, patch

from plaza_mqtt import Route
from test_network_lab import prepare
from test_network_peer import pairing, seed

from store_link import Link, Settings, digest, issue
from store_link.config import Message, Refused, Trust, now
from store_link.control import Channel
from store_link.ledger import Ledger
from store_link.traffic import Traffic


class DeliveryTests(unittest.IsolatedAsyncioTestCase):
    """覆盖通知、定时复核、请求关联和展示期限的不同失效路径。"""

    def setUp(self) -> None:
        """同一对已确认的节点各自保留独立开关、仓储和收件队列。"""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        with redirect_stdout(io.StringIO()):
            prepare(root)
        tag = seed(root, lose_receipt=False)
        owner = "local-owner"
        nodes = [pairing(root, side) for side in "AB"]
        members = [
            digest(node.peer.certificate) + "/" + digest(owner) for node in nodes
        ]
        issue(root / "issuer/issuer.key", members[0], members[1], root / "approved")
        channels: list[Channel] = []
        for side, node in zip("AB", nodes, strict=True):
            cfg = Settings(
                root / side / "delivery",
                root / side,
                root / "issuer/issuer.pub",
                root / "status.bin",
                root / "approved",
                Route(root / "ca.crt", local=True),
                owner,
                root / side / "link.sock",
                os.getuid(),
            )
            cfg.secure()
            trust = Trust(cfg, node)
            db = Ledger(cfg.root, owner)
            self.addCleanup(db.engine.dispose)
            db.switch(True, "admin", db.status().revision)
            rel = node.active(tag)
            db.prepare(
                rel, trust.remote, "同名店", "entry" if side == "A" else "", "东门"
            )
            db.finish(rel.reference, active=True)
            channels.append(Channel(trust, db, Traffic(cfg), rel))
        self.a, self.b = channels
        # 固定摘要所属窗口，防止恰好跨五分钟边界。实际复核定时器仍走事件循环单调时钟。
        self.tick = (now() // 300000 + 1) * 300000 + 60000
        for module in ("control", "traffic"):
            clock = patch(f"store_link.{module}.now", return_value=self.tick)
            clock.start()
            self.addCleanup(clock.stop)
        self.requests = asyncio.Queue[Message]()
        self.responses = asyncio.Queue[Message]()
        self.receiver = AsyncMock(spec=Link)
        self.receiver.send.side_effect = self.requests.put
        self.receiver.receive.side_effect = self.responses.get
        self.b.link = self.receiver
        self.b.verified = True
        self.tasks: list[asyncio.Task[None]] = []
        self.addAsyncCleanup(self._stop)

    async def _stop(self) -> None:
        """回收所有模拟端点并传播后台任务的意外异常。"""
        for task in self.tasks:
            task.cancel()
        for task in self.tasks:
            try:
                await task
            except asyncio.CancelledError:
                pass

    async def _read(self) -> tuple[asyncio.Task[Message], Message]:
        """挂起一份真实摘要请求，并取得唯一请求号以控制回复时序。"""
        request = asyncio.create_task(self.b.summary(self.b.current().epoch))
        packet = await asyncio.wait_for(self.requests.get(), 1)
        self.assertEqual(packet["op"], "traffic.summary.read")
        return request, packet

    def _reply(
        self, packet: Message, epoch: int, lease: int, revision: int = 1
    ) -> Message:
        """构造当前窗口的合法完整观测，确保拒绝只由待测授权或时效触发。

        :param packet: 当前申请的消息。
        :param epoch: 应答授权代次。
        :param lease: 该结果的绝对显示截止时间。
        :param revision: 本窗统计修订。
        """
        end = self.tick // 300000 * 300000
        return {
            "op": packet["op"],
            "request": packet["request"],
            "epoch": epoch,
            "leaseUntil": lease,
            "summary": {
                "start": end - 300000,
                "end": end,
                "asOf": end,
                "revision": revision,
                "plannedMs": 300000,
                "validMs": 300000,
                "state": "complete",
                "entries": 0,
            },
        }

    async def test_lost_notification_is_repaired_by_periodic_directory(self) -> None:
        """丢掉暂停通知，A 立即拒绝旧授权。B 的下一轮五秒复核应独立收敛。"""
        dropped: list[Message] = []

        async def deliver(message: Message) -> None:
            """只丢失授权通知，其余真实控制消息照常送达。

            :param message: A 通过 Link 发出的原始响应。
            """
            if message["op"] == "grant.changed":
                dropped.append(message)
            else:
                await self.responses.put(message)

        sender = AsyncMock(spec=Link)
        sender.send.side_effect = deliver
        sender.receive.side_effect = self.requests.get
        self.a.link = sender
        self.b.verified = False
        with (
            patch.object(
                self.a.traffic,
                "sources",
                return_value={"entry": {"shopId": "shop_a", "label": "东门"}},
            ),
            patch.object(self.a.traffic, "read") as read,
        ):
            self.tasks.extend(
                [
                    asyncio.create_task(self.a._serve(sender)),
                    asyncio.create_task(self.b._receive(self.receiver)),
                    asyncio.create_task(self.b._sync()),
                ]
            )
            async with asyncio.timeout(1):
                while not self.b.connected:
                    await asyncio.sleep(0.01)
            self.a.db.change(self.a.ref, 1, "pause")
            await self.a.notify(2)
            self.assertEqual(dropped, [{"op": "grant.changed", "epoch": 2}])
            self.assertEqual(self.b.current().status(), "active")
            with self.assertRaisesRegex(Refused, "stale"):
                await self.b.summary(1)
            read.assert_not_awaited()
            async with asyncio.timeout(6):
                while self.b.current().epoch == 1:
                    await asyncio.sleep(0.05)
            self.assertEqual(self.b.current().status(), "paused")
            self.assertEqual(self.b.current().epoch, 2)
            sent = self.receiver.send.await_count
            for epoch in (1, 2):
                with self.assertRaisesRegex(Refused, "denied"):
                    await self.b.summary(epoch)
            self.assertEqual(self.receiver.send.await_count, sent)
            read.assert_not_awaited()

    async def test_transient_traffic_failure_keeps_control(self) -> None:
        """客流接口暂不可用时隐藏数值，恢复后沿原通道复核，避免反复拨号。"""
        sender = AsyncMock(spec=Link)
        sender.send.side_effect = self.responses.put
        sender.receive.side_effect = self.requests.get
        self.a.link = sender
        self.b.verified = False
        with (
            patch.object(
                self.a.traffic,
                "sources",
                side_effect=[
                    Refused("unavailable"),
                    {"entry": {"shopId": "shop_a", "label": "东门"}},
                ],
            ),
            patch.object(
                self.a.traffic,
                "read",
                side_effect=Refused("unavailable"),
            ),
        ):
            self.tasks.extend(
                [
                    asyncio.create_task(self.a._serve(sender)),
                    asyncio.create_task(self.b._receive(self.receiver)),
                    asyncio.create_task(self.b._sync()),
                ]
            )
            async with asyncio.timeout(1):
                while self.b.problem != "unavailable":
                    await asyncio.sleep(0.01)
            self.assertFalse(self.b.connected)
            with self.assertRaisesRegex(Refused, "denied"):
                await self.b.summary(1)
            self.assertNotIn("label", sender.send.await_args.args[0])
            self.b.changed.set()
            async with asyncio.timeout(1):
                while not self.b.connected:
                    await asyncio.sleep(0.01)
            self.assertIsNone(self.b.problem)
            self.assertEqual(self.b.current().status(), "active")
            with self.assertRaisesRegex(Refused, "unavailable"):
                await self.b.summary(1)
            self.assertTrue(all(not job.done() for job in self.tasks))

    def test_unchanged_epoch_cannot_restore_paused_grant(self) -> None:
        """暂停与恢复须各自推进代次，即使关系和截止时间都相同。"""
        row = self.b.current()
        self.b.db.sync(row.id, 2, "paused", row.until, "已暂停共享")
        with self.assertRaisesRegex(Refused, "stale"):
            self.b.db.sync(row.id, 2, "active", row.until, "东门")
        self.assertEqual(self.b.current().status(), "paused")
        self.b.db.sync(row.id, 3, "active", row.until, "东门")
        self.assertEqual(self.b.current().status(), "active")

    async def test_notification_invalidates_inflight_and_lower_directory(self) -> None:
        """更高代次立即废止在途请求，晚到旧答复和较低代次目录都不能恢复许可。"""
        self.tasks.append(asyncio.create_task(self.b._receive(self.receiver)))
        pending, query = await self._read()
        await self.responses.put({"op": "grant.changed", "epoch": 2})
        await self.responses.put(self._reply(query, 1, self.tick + 15000))
        with self.assertRaisesRegex(Refused, "stale"):
            await pending
        self.assertFalse(self.b.connected)
        self.assertEqual(self.b.current().epoch, 1)
        sync = asyncio.create_task(self.b._sync())
        packet = await asyncio.wait_for(self.requests.get(), 1)
        self.assertEqual(packet["op"], "resources.list")
        await self.responses.put(
            {
                "op": "resources.list",
                "request": packet["request"],
                "epoch": 1,
                "state": "active",
                "until": self.b.current().until,
                "label": "东门",
            }
        )
        with self.assertRaisesRegex(Refused, "stale"):
            await asyncio.wait_for(sync, 1)
        self.assertFalse(self.b.connected)
        with self.assertRaisesRegex(Refused, "denied"):
            await self.b.summary(1)

    async def test_previous_connection_or_epoch_cannot_deliver(self) -> None:
        """即使请求号吻合，旧代次和旧连接也不能将合规客流数字交给页面。"""
        self.tasks.append(asyncio.create_task(self.b._receive(self.receiver)))
        self.b.db.sync(self.b.ref, 2, "active", self.b.current().until, "东门")
        pending, packet = await self._read()
        await self.responses.put(self._reply(packet, 1, self.tick + 15000))
        with self.assertRaisesRegex(Refused, "stale"):
            await pending
        pending, packet = await self._read()
        self.b.link = AsyncMock(spec=Link)
        await self.responses.put(self._reply(packet, 2, self.tick + 15000))
        with self.assertRaisesRegex(Refused, "stale"):
            await pending

    async def test_expired_display_and_authorization(self) -> None:
        """显示许可已经到期时不返回数字，业务授权在等待中到期同样拒绝。"""
        self.tasks.append(asyncio.create_task(self.b._receive(self.receiver)))
        pending, packet = await self._read()
        await self.responses.put(self._reply(packet, 1, self.tick))
        with self.assertRaisesRegex(Refused, "expired"):
            await pending
        pending, packet = await self._read()
        with patch("store_link.ledger.now", return_value=self.b.current().until):
            await self.responses.put(self._reply(packet, 1, self.tick + 15000))
            with self.assertRaisesRegex(Refused, "stale"):
                await pending
            with self.assertRaisesRegex(Refused, "denied"):
                await self.b.summary(1)

    async def test_matching_response_and_monotonic_revision(self) -> None:
        """先收合法零值，再拒绝同窗口的低修订。过长的显示许可须在 B 截断。"""
        self.tasks.append(asyncio.create_task(self.b._receive(self.receiver)))
        pending, packet = await self._read()
        answer = self._reply(packet, 1, self.tick + 60000, revision=3)
        await self.responses.put({**answer, "request": "unrelated"})
        await self.responses.put({"op": "grant.changed", "epoch": 1})
        await self.responses.put(answer)
        result = await pending
        self.assertEqual(result["summary"], answer["summary"])
        self.assertEqual(result["leaseUntil"], self.tick + 15000)
        late, packet = await self._read()
        await self.responses.put(self._reply(packet, 1, self.tick + 15000, revision=2))
        with self.assertRaisesRegex(Refused, "stale"):
            await late
