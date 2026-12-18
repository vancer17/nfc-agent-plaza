"""M3 单通道 SDP 边界与双向 READY。实际 UDP 仅在独立测试命名空间中运行。

测试使用新建 PeerConnection 和真实 DTLS 证书，不依赖 MQTT、邮件、摄像头或公网。
"""

import asyncio
import re
import unittest
from hashlib import sha256
from unittest.mock import patch

from aioice import Connection
from aioice.ice import get_host_addresses

from plaza_rtc import DirectError, DirectPeer, validate_sdp

_ISOLATED = set(get_host_addresses(use_ipv4=True, use_ipv6=True)) == {"192.0.2.15"}


def _offer(host: str = "2001:db9:ac::1") -> str:
    """仅构造解析器输入，测试不会向该地址提交任何 ICE 探测。

    :param host: 模拟的候选端点。
    """
    family = 6 if ":" in host else 4
    return "\r\n".join(
        (
            "v=0",
            "o=- 1 1 IN IP4 0.0.0.0",
            "s=-",
            "t=0 0",
            "a=group:BUNDLE 0",
            "a=msid-semantic:WMS *",
            "m=application 42000 UDP/DTLS/SCTP webrtc-datachannel",
            f"c=IN IP{family} {host}",
            "a=mid:0",
            "a=sctp-port:5000",
            "a=max-message-size:262144",
            f"a=candidate:a 1 udp 2130706431 {host} 42000 typ host",
            "a=end-of-candidates",
            "a=ice-ufrag:test",
            "a=ice-pwd:abcdefghijklmnopqrstuvwxyz",
            "a=fingerprint:sha-256 " + ":".join(["AF"] * 32),
            "a=setup:actpass",
            "",
        )
    )


class DescriptionTests(unittest.TestCase):
    """不依赖操作系统接口的远端输入策略。"""

    def test_expected_role_and_fingerprint(self) -> None:
        """应答者必须使用本轮规定的 DTLS 角色，指纹在两个阶段均规范化。"""
        offer = _offer()
        answer = offer.replace("actpass", "active")
        self.assertEqual(validate_sdp(offer, offer=True), "af" * 32)
        self.assertEqual(validate_sdp(answer, offer=False), "af" * 32)
        for text, role in ((offer, False), (answer, True)):
            with self.assertRaises(DirectError):
                validate_sdp(text, offer=role)

    def test_forbidden_targets(self) -> None:
        """不允许内部、合成、保留、元数据、过渡、共享网段和域名目标。"""
        for ip in (
            "127.0.0.1",
            "10.0.0.8",
            "172.31.0.5",
            "192.168.1.1",
            "100.64.0.1",
            "198.18.0.1",
            "169.254.169.254",
            "168.63.129.16",
            "192.0.2.15",
            "224.0.0.1",
            "255.255.255.255",
            "hostname.local",
            "::1",
            "::ffff:10.0.0.1",
            "fe80::a",
            "ff02::1",
            "fd00::a",
            "2001:db8::1",
            "2001:db9:ac::1%eth0",
            "2002:7f00:1::",
            "64:ff9b::1",
        ):
            with self.subTest(ip=ip), self.assertRaises(DirectError) as error:
                validate_sdp(_offer(ip), offer=True)
            self.assertEqual(str(error.exception), "sdp")

    def test_reject_ambiguous_or_mixed_sdp(self) -> None:
        """拒绝隐藏的私网候选、非 UDP、音视频、附属地址、重复字段和超限描述。"""
        valid = _offer()
        extra = "a=candidate:b 1 udp 100 127.0.0.1 49000 typ host\r\n"
        too_many = "".join(
            f"a=candidate:{i} 1 udp 100 2001:db9:ac::1 {50000 + i} typ host\r\n"
            for i in range(16)
        )
        for case, invalid in enumerate(
            (
                valid.replace("a=end-of-candidates", extra + "a=end-of-candidates"),
                valid.replace("a=end-of-candidates", too_many + "a=end-of-candidates"),
                valid.replace(" 42000 ", " 53 "),
                valid.replace(" udp ", " tcp "),
                valid.replace("typ host", "typ relay"),
                valid.replace("typ host", "typ prflx"),
                valid.replace("typ host", "typ host raddr 10.0.0.1 rport 1234"),
                valid.replace("typ host", "typ host unknown value"),
                valid.replace("sha-256", "sha-1"),
                valid.replace(
                    "a=fingerprint:", "a=fingerprint:sha-256 AA\r\na=fingerprint:"
                ),
                valid.replace("a=mid:0", "a=mid:0\r\na=mid:0"),
                valid.replace(
                    "a=group:BUNDLE 0", "a=group:BUNDLE 0\r\na=group:BUNDLE 0"
                ),
                valid.replace("a=mid:0", "a=ice-options:trickle\r\na=mid:0"),
                valid.replace("a=mid:0", "a=rtcp:6000 IN IP4 10.0.0.1\r\na=mid:0"),
                valid.replace("0.0.0.0", "10.0.0.1"),
                valid.replace("a=end-of-candidates\r\n", ""),
                valid + "m=video 9 UDP/TLS/RTP/SAVPF 96\r\n",
                valid + "b" * 65536,
            )
        ):
            with self.subTest(case=case), self.assertRaises(DirectError):
                validate_sdp(invalid, offer=True)


@unittest.skipUnless(_ISOLATED, "需要独立测试网卡")
class DirectTests(unittest.IsolatedAsyncioTestCase):
    """实网协议栈验证，不以模拟状态代替真实握手与实际候选选择。"""

    async def asyncSetUp(self) -> None:
        """为每轮独立分配密钥与通道，退出测试时释放传输。"""
        self.revoked = False
        self.a = DirectPeer(lab=True, authorize=self._authorize)
        self.b = DirectPeer(lab=True)
        self.addAsyncCleanup(self.a.close)
        self.addAsyncCleanup(self.b.close)

    def _authorize(self) -> None:
        """在真实通道等待期间模拟本端撤权，由同步回调阻止继续交付。"""
        if self.revoked:
            raise ValueError("测试撤权")

    async def _exchange(self, *, corrupt: bool = False) -> str:
        """手工转递同一对端点的完整描述，返回双方可独立构造的摘要。

        :param corrupt: 将应答证书指纹替换为其他合法长度值。
        """
        offer = await self.a.offer()
        answer = await self.b.answer(offer)
        self.assertNotEqual(
            validate_sdp(offer, offer=True, lab=True),
            validate_sdp(answer, offer=False, lab=True),
        )
        if corrupt:
            answer = re.sub(
                r"a=fingerprint:sha-256 [A-F0-9:]+",
                "a=fingerprint:sha-256 " + ":".join(["00"] * 32),
                answer,
            )
        await self.a.accept(answer)
        return sha256((offer + answer).encode("ascii")).hexdigest()

    async def test_ready_and_synthetic_sample(self) -> None:
        """双方握手成功后，可以由应答方作为授权接收方执行合成问答。"""
        binding = await self._exchange()
        self.assertEqual(self.a.candidates, "host4=1,host6=0,srflx4=0")
        self.assertEqual(self.b.candidates, self.a.candidates)
        paths = await asyncio.gather(self.a.ready(binding), self.b.ready(binding))
        self.assertEqual(paths, ["v4:host-host"] * 2)
        self.assertEqual(
            await asyncio.gather(self.a.sample(False), self.b.sample(True)), paths
        )
        with self.assertRaisesRegex(DirectError, "sample"):
            await self.b.sample(True)

    async def test_revoke_during_request_wait(self) -> None:
        """本端已进入等待请求的状态，收到请求前撤权必须阻止返回合成结果。"""
        binding = await self._exchange()
        await asyncio.gather(self.a.ready(binding), self.b.ready(binding))
        responding = asyncio.create_task(self.a.sample(False))
        await asyncio.sleep(0)
        self.revoked = True
        source, receiver = await asyncio.gather(
            responding, self.b.sample(True), return_exceptions=True
        )
        self.assertIsInstance(source, DirectError)
        self.assertEqual(str(source), "authorization")
        self.assertIsInstance(receiver, DirectError)

    async def test_revoked_before_ready(self) -> None:
        """在提交应答后撤权，不能将 DTLS 连接当作已核对的业务通道。"""
        binding = await self._exchange()
        self.revoked = True
        source, receiver = await asyncio.gather(
            self.a.ready(binding), self.b.ready(binding), return_exceptions=True
        )
        self.assertIsInstance(source, DirectError)
        self.assertEqual(str(source), "authorization")
        self.assertIsInstance(receiver, DirectError)

    async def test_path_unavailable_before_query(self) -> None:
        """实际连接成立后注入底层路径观测失效，不能只凭 DTLS 状态继续发送。"""
        binding = await self._exchange()
        await asyncio.gather(self.a.ready(binding), self.b.ready(binding))
        with (
            patch.object(Connection, "get_statistics", return_value=[]),
            self.assertRaisesRegex(DirectError, "path"),
        ):
            await self.a.sample(True)

    async def test_cannot_skip_ready(self) -> None:
        """即使协商已提交，未经应用层确认仍禁止提前发送请求。"""
        await self._exchange()
        with self.assertRaisesRegex(DirectError, "sample"):
            await self.a.sample(True)

    async def test_mismatched_binding(self) -> None:
        """相同的 DTLS 连接不能借用另一轮的信令与身份摘要。"""
        binding = await self._exchange()
        results = await asyncio.gather(
            self.a.ready(binding),
            self.b.ready("0" * 64),
            return_exceptions=True,
        )
        self.assertTrue(all(isinstance(item, DirectError) for item in results))
        self.assertIn("ready", [str(item) for item in results])

    async def test_wrong_certificate(self) -> None:
        """即使指纹可解析，实际证书不匹配也不能通过握手。"""
        binding = await self._exchange(corrupt=True)
        with self.assertRaisesRegex(DirectError, "dtls"):
            await self.a.ready(binding)

    async def test_no_address_and_fake_dns(self) -> None:
        """不允许将隔离测试地址作为公网候选，拒绝合成 STUN 解析结果。"""
        with self.assertRaisesRegex(DirectError, "no_candidate"):
            await DirectPeer().offer()
        with self.assertRaisesRegex(DirectError, "stun_dns"):
            await DirectPeer("stun:198.18.0.1:3478").offer()
        with self.assertRaisesRegex(DirectError, "stun_dns"):
            DirectPeer("turn:example.invalid")
