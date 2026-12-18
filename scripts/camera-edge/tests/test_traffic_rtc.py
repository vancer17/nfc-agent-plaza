"""门店监控的 UDP 绑定验收。真实 ICE 套接字仅在回环接口工作，不访问任何摄像头或授权目录。"""

import asyncio
import socket
import unittest
from functools import partial
from importlib.util import find_spec

if find_spec("aiortc") is None:
    raise unittest.SkipTest("WebRTC 验收使用独立的监控运行时")

from aioice import Connection
from aiortc import RTCConfiguration, RTCPeerConnection

from monitor.rtc import publish
from monitor.rtc_udp import MediaLoop, media_loop_factory
from monitor.video import Viewer

_HOST = "127.0.0.1"  # 测试限定到回环，不依赖主机实际网卡。


def _ports() -> range:
    """借助内核取得本轮可用端口；由实际 ICE 组件完成独占绑定。"""
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        probe.bind((_HOST, 0))
        port = probe.getsockname()[1]
        return range(port, port + 1)


class LocalMediaTest(unittest.TestCase):
    """按部署入口、端口占用和媒体协商失败路径验证流式服务的边界。"""

    def test_origin_and_limits(self) -> None:
        """仅允许显式内网 HTTPS 站点与小段端口，不让错误配置退回动态端口。"""
        origin, spec = "https://192.168.0.42:8443", "25600-25615"
        loop = media_loop_factory(origin, spec)()
        try:
            self.assertEqual(loop.host, "192.168.0.42")
            self.assertEqual(loop.ports, range(25600, 25616))
        finally:
            loop.close()
        for other in ("https://localhost", "https://0.0.0.0", "https://203.0.113.42", "http://192.168.0.42"):
            with self.subTest(origin=other), self.assertRaises(ValueError):
                media_loop_factory(other, spec)
        for invalid in ("", "1023-1025", "65000-65064", "65535-65536", "25615-25600", "25600", "0-0"):
            with self.subTest(spec=invalid), self.assertRaises(ValueError):
                media_loop_factory(origin, invalid)

    def test_exclusive_binding(self) -> None:
        """首个无关地址不应阻断本站协商。占满时不溢出范围，归还后下一路应恢复。"""
        ports = _ports()

        async def exercise() -> None:
            """让 aioice 自行枚举候选，检查发布的 IP 和端口就是被独占的套接字。"""
            other = "127.0.0.2"
            first, second = Connection(ice_controlling=False), Connection(ice_controlling=False)
            try:
                candidates = await first.get_component_candidates(1, [other, _HOST, "::1"])
                self.assertEqual([(c.host, c.port) for c in candidates], [(_HOST, ports.start)])
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
                    probe.bind((other, ports.start))
                with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe, self.assertRaises(OSError):
                    probe.bind((_HOST, ports.start))
                with self.assertLogs("monitor.rtc_udp", level="WARNING"):
                    self.assertEqual(await second.get_component_candidates(1, [_HOST]), [])
            finally:
                await asyncio.gather(first.close(), second.close())
            with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
                probe.bind((_HOST, ports.start))

        asyncio.run(exercise(), loop_factory=partial(MediaLoop, _HOST, ports))

    def test_no_lan_candidate(self) -> None:
        """本站不存在于候选中时仅当前协商失败，不下发虚假地址、不泄露浏览器信令。"""
        async def exercise() -> None:
            """用真实的只收提议测试没有有效媒体地址时的终止路径。"""
            client = RTCPeerConnection(RTCConfiguration(iceServers=[]))

            def allowed() -> bool:
                """模拟正在观看的合法客户端。"""
                return True

            async def respond(_sdp: str) -> None:
                """空候选不能返回可用的媒体应答。"""
                self.fail("发布了不存在的端口")

            try:
                client.addTransceiver("video", direction="recvonly")
                offer = await client.createOffer()
                with self.assertLogs("monitor.rtc", level="WARNING") as log, self.assertRaises(OSError):
                    await publish(Viewer(False, allowed), offer.sdp, _HOST, allowed, respond)
                self.assertIn("stage=candidate", log.output[-1])
                self.assertNotIn("ice-pwd", log.output[-1])
            finally:
                await client.close()

        # aioice 不会主动公布回环地址，其他本机地址均应被拒绝。
        asyncio.run(exercise(), loop_factory=partial(MediaLoop, _HOST, _ports()))
