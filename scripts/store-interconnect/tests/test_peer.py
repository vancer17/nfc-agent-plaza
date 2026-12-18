"""P2-R0 直连边界与实际 DataChannel 验证。

常规测试不发起网络请求。仅当测试进程位于单独的文档地址命名空间时，
才允许两个真实 Peer 在该网卡上互发数据，验证候选选择与短连接释放。
"""

import asyncio
import unittest

from aioice.ice import get_host_addresses

from interconnect import Peer

_ISOLATED = set(get_host_addresses(use_ipv4=True, use_ipv6=True)) == {"192.0.2.15"}


def _offer(host: str, kind: str = "host") -> str:
    """构造仅用于输入校验的远端描述，不向该地址发送网络包。

    :param host: 应在连接前被拒绝的目标。
    :param kind: ICE 候选类型。
    :return: 具有测试指纹的 SDP。
    """
    return "\r\n".join(
        (
            "v=0",
            "o=- 1 1 IN IP4 0.0.0.0",
            "s=-",
            "t=0 0",
            "m=application 42000 UDP/DTLS/SCTP webrtc-datachannel",
            "c=IN IP4 192.0.2.15",
            "a=mid:0",
            "a=sctp-port:5000",
            f"a=candidate:1 1 udp 200 192.0.2.15 42000 typ {kind}",
            f"a=candidate:2 1 udp 201 {host} 42001 typ host",
            "a=end-of-candidates",
            "a=ice-ufrag:probe",
            "a=ice-pwd:abcdefghijklmnopqrstuvwxyz",
            "a=fingerprint:sha-256 " + ":".join(["01"] * 32),
            "a=setup:actpass",
            "",
        )
    )


class PeerTests(unittest.IsolatedAsyncioTestCase):
    """验证真实协商的能力边界和试点查询。"""

    def test_no_turn_or_implicit_credentials(self) -> None:
        """部署端拒绝中继、转义地址和无效端口。"""
        for address in (
            "turn:relay.test",
            "turns:relay.test",
            "stun:user@host",
            "stun:a:0",
            "stun:a:65536",
        ):
            with self.subTest(address=address), self.assertRaises(ValueError):
                Peer(stun=address)

    async def test_reject_private_stun(self) -> None:
        """解析后仍须拒绝非公网单播和本机地址。"""
        for target in (
            "127.0.0.1",
            "169.254.169.254",
            "10.0.0.1",
            "224.0.0.1",
            "100.64.0.1",
        ):
            with self.subTest(target=target), self.assertRaises(ValueError):
                await Peer(stun=f"stun:{target}").offer()

    async def test_reject_untrusted_sdp(self) -> None:
        """拒绝私网、元数据、域名、额外媒体和过大描述，错误不回显凭据。"""
        invalid = _offer("127.0.0.1")
        for value in (
            invalid,
            "",
            "v=0",
            "x" * 65537,
            invalid + "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n",
        ):
            peer = Peer()
            with self.assertRaises(ValueError) as caught:
                await peer.answer(value)
            self.assertNotIn("abcdefghijklmnopqrstuvwxyz", str(caught.exception))
            await peer.close()

    @unittest.skipUnless(_ISOLATED, "需要独立测试网卡")
    async def test_no_public_candidate_and_cancel(self) -> None:
        """公网模式不发布测试地址，取消等待后也不能复用原连接。"""
        with self.assertRaises(ConnectionError):
            await Peer().offer()
        caller = Peer(lab=True)
        await caller.offer()
        pending = asyncio.create_task(caller.check())
        await asyncio.sleep(0)
        pending.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await pending
        with self.assertRaises(RuntimeError):
            await caller.offer()

    @unittest.skipUnless(_ISOLATED, "需要独立测试网卡")
    async def test_reject_mixed_candidates(self) -> None:
        """合法候选不能掩盖另一条禁用候选或 TURN 中继。"""
        for address in (
            "127.0.0.1",
            "169.254.169.254",
            "10.0.0.5",
            "host.local",
            "::1",
        ):
            with self.subTest(host=address), self.assertRaises(ValueError):
                await Peer(lab=True).answer(_offer(address))
        with self.assertRaises(ValueError):
            await Peer(lab=True).answer(_offer("192.0.2.15", "relay"))
        with self.assertRaises(ValueError):
            Peer(stun="stun:example.test", lab=True)

    @unittest.skipUnless(_ISOLATED, "需要独立测试网卡")
    async def test_data_only_direct_round_trip(self) -> None:
        """真实交换两轮独立的纯数据 SDP 和 JSON-RPC，断开不复用旧凭据。"""
        previous = ""
        for _ in range(2):
            caller, callee = Peer(lab=True), Peer(lab=True)
            try:
                offer = await caller.offer()
                credential = next(
                    line for line in offer.splitlines() if line.startswith("a=ice-pwd:")
                )
                self.assertTrue(previous != credential)
                previous = credential
                self.assertEqual(
                    [
                        line.split()[0]
                        for line in offer.splitlines()
                        if line.startswith("m=")
                    ],
                    ["m=application"],
                )
                await caller.accept(await callee.answer(offer))
                paths = await asyncio.gather(caller.check(), callee.check())
                self.assertEqual(paths, ["host->host", "host->host"])
            finally:
                await asyncio.gather(caller.close(), callee.close())
