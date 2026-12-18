"""M4 唯一有序控制通道的隔离实测。只在独立网卡上建立真实 WebRTC 连接。"""

import asyncio
import unittest
from hashlib import sha256
from unittest.mock import patch

from aioice import Connection
from aioice.ice import get_host_addresses

from plaza_rtc import ControlPeer, DirectError

_ISOLATED = set(get_host_addresses(use_ipv4=True, use_ipv6=True)) == {"192.0.2.15"}


@unittest.skipUnless(_ISOLATED, "需要独立测试网卡")
class ControlTests(unittest.IsolatedAsyncioTestCase):
    """检查握手边界、收发背压、撤权及有序结束，整个流程不接入业务设备。"""

    async def asyncSetUp(self) -> None:
        """每个用例都使用自己的 DTLS 证书和通道。"""
        self.revoked = False
        self.a = ControlPeer(lab=True, authorize=self._authorize)
        self.b = ControlPeer(lab=True)
        self.addAsyncCleanup(self.a.close)
        self.addAsyncCleanup(self.b.close)

    def _authorize(self) -> None:
        """模拟本地关系随时失效。"""
        if self.revoked:
            raise ValueError("已撤权")

    async def _exchange(self) -> None:
        """交换合规的单段描述并核验实际路径。"""
        offer = await self.a.offer()
        answer = await self.b.answer(offer)
        await self.a.accept(answer)
        binding = sha256((offer + answer).encode("ascii")).hexdigest()
        routes = await asyncio.gather(self.a.ready(binding), self.b.ready(binding))
        self.assertEqual(routes, ["v4:host-host"] * 2)

    async def test_control_requires_ready_and_has_no_video(self) -> None:
        """通道没有一次性问答入口，握手前不允许发送、接收或确认控制消息。"""
        self.assertFalse(hasattr(self.a, "sample"))
        with self.assertRaisesRegex(DirectError, "state"):
            self.a.send_control("before")
        with self.assertRaisesRegex(DirectError, "state"):
            await self.a.receive_control()
        with self.assertRaisesRegex(DirectError, "state"):
            self.a.check_control()
        await self._exchange()
        self.assertEqual([self.a.video_tracks, self.b.video_tracks], [0, 0])

    async def test_full_duplex_and_graceful_end(self) -> None:
        """双向重复投递，在读端延迟读取最后一帧时也能完整收尾。"""
        await self._exchange()
        for i in range(24):
            self.a.send_control(f"a{i}")
            self.b.send_control(f"b{i}")
            self.assertEqual(await self.a.receive_control(), f"b{i}")
            self.assertEqual(await self.b.receive_control(), f"a{i}")
        self.a.send_control("x" * 65536)
        finishing = asyncio.create_task(self.a.finish_control())
        await asyncio.wait_for(self.b._ended.wait(), 2)
        with self.assertRaisesRegex(DirectError, "state"):
            await self.b.finish_control()
        self.assertEqual(await self.b.receive_control(), "x" * 65536)
        await asyncio.gather(finishing, self.b.finish_control())
        for peer in (self.a, self.b):
            with self.assertRaisesRegex(DirectError, "^closed$"):
                peer.send_control("after")
            with self.assertRaisesRegex(DirectError, "^closed$"):
                await peer.receive_control()

    async def test_disconnect_wakes_waiter(self) -> None:
        """远端立即关闭时，阻塞中的读者获得固定的断开错误。"""
        await self._exchange()
        reading = asyncio.create_task(self.a.receive_control())
        await asyncio.sleep(0)
        await self.b.close()
        with self.assertRaisesRegex(DirectError, "^closed$"):
            await asyncio.wait_for(reading, 2)

    async def test_unexpected_second_channel(self) -> None:
        """对端额外协商数据通道时，原控制会话也必须停止交付。"""
        await self._exchange()
        if not self.a._pc:
            self.fail("缺少已握手的真实连接")
        self.a._pc.createDataChannel("unexpected")
        with self.assertRaisesRegex(DirectError, "^closed$"):
            await asyncio.wait_for(self.b.receive_control(), 2)

    async def test_abrupt_disconnect_during_finish(self) -> None:
        """等待结束标记时若远端直接释放连接，不应误报优雅收尾成功。"""
        await self._exchange()
        finishing = asyncio.create_task(self.a.finish_control())
        await asyncio.wait_for(self.b._ended.wait(), 2)
        await self.b.close()
        with self.assertRaisesRegex(DirectError, "^closed$"):
            await asyncio.wait_for(finishing, 2)

    async def test_authorization_before_delivery(self) -> None:
        """接收等待期间撤权后，已到达的合法帧也不能继续交付。"""
        await self._exchange()
        reading = asyncio.create_task(self.a.receive_control())
        await asyncio.sleep(0)
        self.revoked = True
        self.b.send_control("no")
        with self.assertRaisesRegex(DirectError, "authorization"):
            await asyncio.wait_for(reading, 2)
        self.revoked = False
        with self.assertRaisesRegex(DirectError, "authorization"):
            self.a.send_control("no")

    async def test_revoke_before_send(self) -> None:
        """已完成握手后也逐条核实发送授权。"""
        await self._exchange()
        self.revoked = True
        with self.assertRaisesRegex(DirectError, "authorization"):
            self.a.send_control("no")

    async def test_failed_path_observation(self) -> None:
        """实际候选对不可观测时中止，观测恢复也不能沿用旧连接。"""
        await self._exchange()
        with (
            patch.object(Connection, "get_statistics", return_value=[]),
            self.assertRaisesRegex(DirectError, "path"),
        ):
            self.a.check_control()
        with self.assertRaisesRegex(DirectError, "path"):
            self.a.send_control("no")

    async def test_invalid_outbound(self) -> None:
        """发送方拒绝空帧、超限、多字节字符及保留控制字符。"""
        await self._exchange()
        for text in ("", "x" * 65537, "测试", "\x1eFIN"):
            with self.assertRaisesRegex(DirectError, "control_frame"):
                self.a.send_control(text)
        self.a.send_control("ok")
        self.assertEqual(await self.b.receive_control(), "ok")

    async def test_invalid_inbound(self) -> None:
        """即使对方直接发送二进制帧，本端也不会将其交给业务。"""
        await self._exchange()
        self.a._channel.send(b"data")
        with self.assertRaisesRegex(DirectError, "control_frame"):
            await asyncio.wait_for(self.b.receive_control(), 2)

    async def test_inbound_backpressure(self) -> None:
        """慢消费者超出接收队列上限时终止会话，禁止交付截断的队列。"""
        await self._exchange()
        for i in range(17):
            self.a.send_control(f"f{i}")
        await asyncio.wait_for(self.b._closed.wait(), 2)
        with self.assertRaisesRegex(DirectError, "control_backpressure"):
            await self.b.receive_control()

    async def test_outbound_backpressure(self) -> None:
        """同步追加超过缓冲预算时立即拒绝，防止等待发送的数据无界增长。"""
        await self._exchange()
        for _ in range(4):
            self.a.send_control("x" * 65536)
        with self.assertRaisesRegex(DirectError, "control_backpressure"):
            self.a.send_control("x")
        for _ in range(4):
            self.assertEqual(len(await self.b.receive_control()), 65536)
