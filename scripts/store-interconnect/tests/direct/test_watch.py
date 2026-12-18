"""M4 合成观看的独立网络验收。真实 ICE、DTLS、SRTP 与 H.264 编解码，不连接设备。"""

import asyncio
import re
import unittest
from unittest.mock import patch

from aioice import Connection
from aioice.ice import get_host_addresses

from plaza_rtc import DirectError, WatchPeer, validate_sdp

_ISOLATED = set(get_host_addresses(use_ipv4=True, use_ipv6=True)) == {"192.0.2.15"}


@unittest.skipUnless(_ISOLATED, "需要独立测试网卡")
class WatchTests(unittest.IsolatedAsyncioTestCase):
    """确保每轮只允许一次已授权、单向且有界的观看。"""

    async def asyncSetUp(self) -> None:
        """分别记录两方授权状态，每个用例重新分配临时证书。"""
        self.revoked_a = self.revoked_b = False
        self.a = WatchPeer(lab=True, authorize=self._sender)
        self.b = WatchPeer(lab=True, authorize=self._viewer)
        self.addAsyncCleanup(self.a.close)
        self.addAsyncCleanup(self.b.close)

    def _sender(self) -> None:
        """模拟发布端实时授权。"""
        if self.revoked_a:
            raise ValueError("拒绝发送")

    def _viewer(self) -> None:
        """模拟观看端实时授权。"""
        if self.revoked_b:
            raise ValueError("拒绝观看")

    async def _exchange(self) -> None:
        """通过独立连接交换描述并在两侧核验实际路径。"""
        offer = await self.b.offer()
        answer = await self.a.answer(offer)
        for sdp, direction in ((offer, "recvonly"), (answer, "sendonly")):
            self.assertIn(f"a={direction}", sdp)
            self.assertIn("a=rtpmap:101 H264/90000", sdp)
            self.assertEqual(sdp.count("m="), 1)
            self.assertEqual(sdp.count("a=fingerprint:"), 1)
            self.assertNotRegex(sdp, r"extmap:|ssrc:|msid:|raddr|sctp|audio")
            with self.assertRaises(DirectError):
                validate_sdp(sdp, offer=sdp == offer, lab=True)
        await self.b.accept(answer)
        routes = await asyncio.gather(self.a.ready(), self.b.ready())
        self.assertEqual(routes, ["v4:host-host"] * 2)

    async def test_explicit_start_and_close(self) -> None:
        """先确认协商后没有发送源，再真实解码并确保双方关闭后计数冻结。"""
        await self._exchange()
        await asyncio.sleep(0.2)
        self.assertEqual((self.a.frames, self.b.frames), (0, 0))
        self.assertIsNone(self.a._source)
        await self.a.start()
        await self.b.first_frame()
        await asyncio.gather(self.a.close(), self.b.close())
        sent = self.a.frames
        self.assertGreater(sent, 0)
        await self.a.close()
        await asyncio.sleep(0.2)
        self.assertEqual((self.a.frames, self.b.frames), (sent, 1))
        with self.assertRaisesRegex(DirectError, "state"):
            await self.a.start()

    async def test_sender_revoked_mid_stream(self) -> None:
        """发送中撤权，在下一次编码前永久失效，恢复授权也不可自动续流。"""
        await self._exchange()
        await self.a.start()
        await self.b.first_frame()
        sent = self.a.frames
        self.revoked_a = True
        await asyncio.sleep(0.25)
        self.revoked_a = False
        await asyncio.sleep(0.2)
        self.assertEqual(self.a.frames, sent)

    async def test_sender_revoked_before_start(self) -> None:
        """视频连接已就绪也不能绕过发布端的最新授权。"""
        await self._exchange()
        self.revoked_a = True
        with self.assertRaisesRegex(DirectError, "authorization"):
            await self.a.start()
        self.assertIsNone(self.a._source)

    async def test_viewer_departure_stops_sender(self) -> None:
        """只关观看端，发送端也应根据传输已关闭的事实停止产帧。"""
        await self._exchange()
        await self.a.start()
        await self.b.first_frame()
        await self.b.close()
        await asyncio.sleep(0.25)
        sent = self.a.frames
        await asyncio.sleep(0.25)
        self.assertEqual(self.a.frames, sent)

    async def test_observation_lost_during_stream(self) -> None:
        """发送过程中失去唯一可观测候选对时，不能沿用上一次的有效路径。"""
        await self._exchange()
        await self.a.start()
        await self.b.first_frame()
        sent = self.a.frames
        with patch.object(Connection, "get_statistics", return_value=[]):
            await asyncio.sleep(0.25)
        self.assertEqual(self.a.frames, sent)

    async def test_idle_viewer_revoked(self) -> None:
        """观看者的授权失效时，无需等待对端实际产帧。"""
        await self._exchange()
        receiving = asyncio.create_task(self.b.first_frame())
        await asyncio.sleep(0)
        self.revoked_b = True
        with self.assertRaisesRegex(DirectError, "authorization"):
            await asyncio.wait_for(receiving, 2)
        self.assertEqual((self.a.frames, self.b.frames), (0, 0))

    async def test_viewer_revoked_while_waiting(self) -> None:
        """首帧等待期间撤权，已解码帧也不得交付。"""
        await self._exchange()
        receiving = asyncio.create_task(self.b.first_frame())
        await asyncio.sleep(0)
        self.revoked_b = True
        await self.a.start()
        with self.assertRaisesRegex(DirectError, "authorization"):
            await receiving
        self.assertEqual(self.b.frames, 0)

    async def test_reject_untrusted_offers(self) -> None:
        """异常提议在申请 ICE 资源之前拒绝，不能借视频试验协商其他媒体。"""
        sdp = await self.b.offer()
        for index, invalid in enumerate(
            (
                sdp.replace("recvonly", "sendrecv"),
                sdp.replace("recvonly", "sendonly"),
                sdp.replace("H264", "VP8"),
                sdp.replace("42e01f", "42e02a"),
                sdp.replace("a=rtcp-mux\r\n", ""),
                sdp.replace("a=rtcp:9 IN IP4 0.0.0.0", "a=rtcp:6000 IN IP4 10.0.0.1"),
                sdp.replace("192.0.2.15", "10.0.0.1"),
                sdp.replace("typ host", "typ host raddr 10.0.0.1 rport 5555"),
                sdp.replace("typ host", "typ relay"),
                sdp.replace("a=mid:0", "a=mid:0\r\na=msid:hidden other"),
                sdp.replace("a=mid:0", "a=mid:0\r\na=sctp-port:5000"),
                sdp + "m=audio 9 UDP/TLS/RTP/SAVPF 96\r\n",
                sdp + "m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n",
            )
        ):
            with self.subTest(case=index):
                peer = WatchPeer(lab=True, authorize=self._sender)
                with self.assertRaisesRegex(DirectError, "^sdp$"):
                    await peer.answer(invalid)
                self.assertIsNone(peer._pc)

    async def test_fingerprint_mismatch(self) -> None:
        """格式合规的伪指纹不能通过真实证书核验。"""
        answer = await self.a.answer(await self.b.offer())
        changed = re.sub(
            r"sha-256 [A-F0-9:]+", "sha-256 " + ":".join(["00"] * 32), answer
        )
        await self.b.accept(changed)
        with self.assertRaisesRegex(DirectError, "dtls|ice"):
            await self.b.ready()
        self.assertEqual((self.a.frames, self.b.frames), (0, 0))

    async def test_order_and_role(self) -> None:
        """观看者不能发布，连接确认之前发布端也无法启动。"""
        answer = await self.a.answer(await self.b.offer())
        await self.b.accept(answer)
        for peer in (self.a, self.b):
            with self.assertRaisesRegex(DirectError, "state"):
                await peer.start()
            self.assertEqual(peer.frames, 0)
