"""动态视频出口的隔离验收。设备与网卡均为样例，端到端取流只使用本机回环合成画面。"""

import importlib.util
import json
import shutil
import socket
import subprocess
import tempfile
import threading
import time
import unittest
from http.client import HTTPConnection
from ipaddress import IPv4Network
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4
from xml.etree import ElementTree as ET

from scripts.monitor.devices.sharing import Relay, Sharing, _configuration
from scripts.monitor.onvif import device as onvif_device, discovery
from scripts.monitor.onvif.media import MEDIA1, MEDIA2
from scripts.monitor.onvif.model import Device
from scripts.monitor.onvif.publisher import _Listener
from scripts.monitor.onvif.tests.test_discovery import request
from scripts.monitor.onvif.tests.test_media import query
from scripts.monitor.onvif.tests.test_service import soap

_HOST = "192.168.33.14"
_READER = "192.168.33.25"


def channel(number: int, reader: str = _READER) -> dict:
    """合成已验证的静音 H.264 机位，携带有别于原机位的尺寸和帧率。"""
    return {
        "id": f"cam{number:016x}", "name": f"小厅{number}", "uuid": str(uuid4()),
        "slot": number, "reader": reader, "h264": f"rtsp://127.0.0.1:18563/{number:032x}",
        "width": 1280, "height": 720, "fps": 15,
    }


class SharingTests(unittest.TestCase):
    """在内存和临时目录检验真实入口的授权与编码契约。"""

    def setUp(self) -> None:
        """模拟本机直联网卡信息，测试不查询宿主机网络。"""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.service = Sharing(_HOST, self.root)
        self.addCleanup(self.service.close)
        mock = patch(
            "scripts.monitor.live.lan.subprocess.check_output",
            return_value=json.dumps([{"addr_info": [{"local": _HOST, "prefixlen": 24}]}]),
        )
        self.addresses = mock.start()
        self.addCleanup(mock.stop)

    def test_empty_uses_no_resources(self) -> None:
        """未开启共享时不读网卡、不绑定新监听，也不写配置。"""
        self.service.apply([])
        self.service.check()
        self.addresses.assert_not_called()
        self.assertIsNone(self.service._relay.process)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_rejects_unknown_addresses_and_duplicate_slots(self) -> None:
        """授权读者必须是直连单个设备，只接收可信的本机回环路径。"""
        original = channel(1)
        for field, value in (
            ("reader", "192.168.33.0/24"), ("reader", _HOST),
            ("reader", "192.168.33.0"), ("reader", "192.168.33.255"),
            ("reader", "10.0.0.1"), ("reader", "127.0.0.1"),
            ("h264", "rtsp://192.168.33.14:8554/door/h264"),
            ("h264", original["h264"].replace("18563", "8554")),
            ("h264", original["h264"].replace("127.", "user:pass@127.")),
            ("h264", original["h264"] + "?video=true"),
            ("h265", original["h264"]), ("id", "../door"), ("id", "area"),
            ("width", 0), ("height", -1), ("fps", 0), ("slot", 64),
        ):
            with self.subTest(field=field, value=value), self.assertRaises(ValueError):
                self.service.apply([{**original, field: value}])
        for field in ("slot", "id", "uuid", "h264"):
            with self.subTest(duplicate=field), self.assertRaises(ValueError):
                self.service.apply([original, {**channel(2), field: original[field]}])
        with self.assertRaises(ValueError):
            Sharing(_HOST, self.root, rtsp_port=8554)
        with self.assertRaises(ValueError):
            Sharing(_HOST, self.root, base_port=18081)
        self.assertIsNone(self.service._relay.process)

    def test_acl_matches_discovery_and_media(self) -> None:
        """两个不同的读者只能发现各自的机位，ONVIF 和 RTSP 一一对应。"""
        a = channel(0)
        b = channel(63, "192.168.33.26")
        b["h265"] = "rtsp://127.0.0.1:18563/" + "a" * 32
        devices, sources = self.service._prepare([b, a])
        self.assertEqual([d.port for d in devices], [18100, 18163])
        config = _configuration(devices, sources)
        self.assertEqual(config["rtspAddress"], f"{_HOST}:18564")
        self.assertEqual(config["rtspTransports"], ["tcp"])
        self.assertTrue(config["pathDefaults"]["sourceOnDemand"])
        self.assertFalse(config["api"])
        responder = discovery._Responder(devices)
        self.assertEqual(responder.reply(request(), ("192.168.33.9", 42000)), [])
        for device, account in zip(devices, config["authInternalUsers"], strict=True):
            reader = str(device.allowed[0].network_address)
            packet, = responder.reply(request(), (reader, 42000))
            self.assertIn(device.xaddr.encode(), packet)
            self.assertNotIn(b"127.0.0.1", packet)
            self.assertEqual(account["ips"], [reader + "/32"])
            self.assertEqual(account["permissions"], [
                {"action": "read", "path": device.camera + "/" + codec}
                for codec in device.codecs
            ])
            profiles = query(device, MEDIA2, "GetProfiles", Type="All")
            self.assertEqual(len(profiles), len(device.codecs))
            self.assertEqual(profiles[0].findtext(".//{*}Resolution/{*}Width"), "1280")
            self.assertEqual(profiles[0].findtext(".//{*}Resolution/{*}Height"), "720")
            self.assertNotIn(b"Baseline", ET.tostring(profiles))
            video = query(device, MEDIA1, "GetVideoSources")
            self.assertEqual(video.findtext(".//{*}Framerate"), "15")
            capability = query(device, MEDIA2, "GetServiceCapabilities")
            self.assertEqual(
                capability.find(".//{*}ProfileCapabilities").get("MaximumNumberOfProfiles"),
                str(len(device.codecs)),
            )
            for profile, codec in zip(profiles, device.codecs, strict=True):
                answer = query(
                    device, MEDIA2, "GetStreamUri", ProfileToken=profile.get("token"), Protocol="RTSP"
                )
                self.assertEqual(answer[0].text, f"rtsp://{_HOST}:18564/{device.camera}/{codec}")
                self.assertIn(device.camera + "/" + codec, config["paths"])
        with self.assertRaises(ValueError):
            query(devices[0], MEDIA2, "GetStreamUri", ProfileToken=a["id"] + "-h265", Protocol="RTSP")

    def test_invalid_grants_preserve_previous_snapshot(self) -> None:
        """错误映射不提交，换读者时先移除原路径，再以新白名单发布。"""
        first, other = channel(0), channel(1)
        with patch.object(self.service._relay, "apply") as relay, patch.object(self.service._publisher, "apply"):
            self.service.apply([first, other])
            with self.assertRaises(ValueError):
                self.service.apply([first, {**other, "reader": "0.0.0.0"}])
            self.assertEqual(relay.call_count, 1)
            self.service.apply([{**first, "reader": "192.168.33.99"}, other])
            before, withdrawn, after = [call.args[0] for call in relay.call_args_list]
            self.assertEqual(list(withdrawn["paths"]), [other["id"] + "/h264"])
            self.assertEqual(before["paths"], after["paths"])
            self.assertEqual(after["authInternalUsers"][0]["ips"], ["192.168.33.99/32"])

    def test_discovery_reuses_multicast_without_announcements(self) -> None:
        """模拟发现套接字，动态设备只绑定组播地址，不挤占原服务的单播发现。"""
        devices, _ = self.service._prepare([channel(3)])
        stop = threading.Event()
        stop.set()
        ready = threading.Event()
        with patch.object(discovery.socket, "socket") as factory:
            discovery.run(devices, stop, ready=ready)
            sock = factory.return_value.__enter__.return_value
            sock.bind.assert_called_once_with(("239.255.255.250", 3702))
            sock.setsockopt.assert_any_call(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.sendto.assert_not_called()
            self.assertTrue(ready.is_set())

    def test_device_capabilities_match_actual_announcement_policy(self) -> None:
        """兼容旧机位，下线公告能力需与实际发现组播行为一致。"""
        devices, _ = self.service._prepare([channel(3)])
        legacy = Device("door", "入口", _HOST, 18081, str(uuid4()), (IPv4Network("192.168.33.0/24"),))
        for camera, expected in ((devices[0], "false"), (legacy, "true")):
            for action in ("GetServiceCapabilities", "GetServices", "GetCapabilities"):
                with self.subTest(camera=camera.camera, action=action):
                    operation = ET.Element(f"{{{onvif_device.DEVICE}}}{action}")
                    if action == "GetServices":
                        ET.SubElement(operation, f"{{{onvif_device.DEVICE}}}IncludeCapability").text = "true"
                    response = onvif_device.respond(camera, operation)
                    system = response.find(".//{*}System")
                    self.assertIsNotNone(system)
                    self.assertEqual(system.get("DiscoveryBye", system.findtext("{*}DiscoveryBye")), expected)

    def test_onvif_failure_withdraws_temporary_grant(self) -> None:
        """端口冲突时不能保留只完成一半的新发布，周期检查继续使用原有授权表。"""
        first, other = channel(0), channel(1)
        with (
            patch.object(self.service._relay, "apply") as relay,
            patch.object(self.service._publisher, "apply", side_effect=[None, OSError(), None]),
        ):
            self.service.apply([first])
            with self.assertRaises(OSError):
                self.service.apply([first, other])
            self.service.check()
            original, staged, restored, checked = [call.args[0] for call in relay.call_args_list]
            self.assertEqual(len(staged["paths"]), 2)
            self.assertEqual(restored, original)
            self.assertEqual(checked, original)


def local_port() -> int:
    """测试端口由内核在 IPv4 回环上分配。"""
    with socket.socket() as temp:
        temp.bind(("127.0.0.1", 0))
        return temp.getsockname()[1]


def local_device(number: int, port: int) -> Device:
    """仅测试适配器允许回环，生产 Device 的私网校验保持开启。"""
    with patch.object(Device, "__post_init__"):
        return Device(
            camera=f"cam{number:016x}", name="模拟", host="127.0.0.1", port=local_port(),
            uuid=str(uuid4()), allowed=(IPv4Network("127.0.0.1/32"),),
            width=128, height=96, fps=10, rtsp_port=port, codecs=("h264",), fixed_encoder=False,
        )


def local_player(device: Device) -> subprocess.Popen:
    """用 FFmpeg 订阅临时 RTSP/TCP 服务，进度中只取实际收到的帧数。"""
    return subprocess.Popen(
        ["ffmpeg", "-nostdin", "-loglevel", "error", "-rtsp_transport", "tcp",
         "-analyzeduration", "500000", "-i", device.stream("h264"), "-map", "0:v:0",
         "-c:v", "copy", "-t", "6", "-progress", "pipe:1", "-f", "null", "-"],
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
    )


class LocalServiceTests(unittest.TestCase):
    """只绑定回环的协议测试，不创建 LAN 广播或接触其他设备。"""

    @unittest.skipUnless(importlib.util.find_spec("waitress"), "需安装监控依赖")
    def test_http_listener(self) -> None:
        """通过真实 HTTP 获取单个配置，关闭后端口可立即重新分配。"""
        device = local_device(1, local_port())
        listener = _Listener(device)
        try:
            connection = HTTPConnection(device.host, device.port, timeout=2)
            self.addCleanup(connection.close)
            connection.request(
                "POST", "/onvif/media2_service", body=soap(f'<GetProfiles xmlns="{MEDIA2}"/>')
            )
            response = connection.getresponse()
            self.assertEqual(response.status, 200)
            result = ET.fromstring(response.read())
            self.assertEqual(len(result.findall(".//{*}Profiles")), 1)
            connection.close()
        finally:
            listener.close()
        self.assertFalse(listener.thread.is_alive())
        replacement = _Listener(device)
        replacement.close()

    @unittest.skipUnless(shutil.which("mediamtx") and shutil.which("ffmpeg"), "需要 MediaMTX 与 ffmpeg")
    def test_shared_rtsp_does_not_interrupt_other_readers(self) -> None:
        """本机合成一路静音视频。另一机位加入或撤销时，原会话仍能接收新帧。"""
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            upstream, relay = Relay(root / "source"), Relay(root / "relay")
            try:
                a = local_device(1, local_port())
                b = local_device(2, a.rtsp_port)
                source = f"127.0.0.1:{local_port()}"
                config = _configuration([a], {})
                config.update(
                    rtspAddress=source, paths={"test": {"source": "publisher"}},
                    authInternalUsers=[{"user": "any", "ips": ["127.0.0.1/32"],
                                        "permissions": [{"action": "read"}, {"action": "publish"}]}],
                )
                config.pop("pathDefaults")
                upstream.apply(config)
                url = "rtsp://" + source + "/test"
                output = ["ffmpeg", "-nostdin", "-loglevel", "error", "-re", "-f", "lavfi",
                          "-i", "color=size=128x96:rate=10", "-an", "-c:v", "libx264",
                          "-tune", "zerolatency", "-g", "5", "-f", "rtsp", "-rtsp_transport", "tcp", url]
                publisher = subprocess.Popen(output, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
                try:
                    time.sleep(0.8)
                    one = {a.camera + "/h264": url}
                    relay.apply(_configuration([a], one))
                    player = local_player(a)
                    try:
                        time.sleep(1.2)
                        self.assertIsNone(player.poll())
                        relay.apply(_configuration([a, b], {**one, b.camera + "/h264": url}))
                        other = local_player(b)
                        try:
                            time.sleep(1.8)
                            self.assertIsNone(other.poll())
                            relay.apply(_configuration([a], one))
                            withdrawn, _ = other.communicate(timeout=2)
                            self.assertIn(b"frame=", withdrawn)
                        finally:
                            other.terminate()
                            other.communicate(timeout=4)
                        self.assertIsNone(player.poll())
                        progress, _ = player.communicate(timeout=8)
                        self.assertEqual(player.returncode, 0)
                        frames = [int(line[6:]) for line in progress.splitlines() if line.startswith(b"frame=")]
                        self.assertGreaterEqual(max(frames), 55)
                    finally:
                        player.terminate()
                        player.communicate(timeout=4)
                    previous = relay.process
                    previous.terminate()
                    previous.wait(timeout=4)
                    relay.apply(_configuration([a], one))
                    self.assertIsNot(relay.process, previous)
                    self.assertIsNone(relay.process.poll())
                finally:
                    publisher.terminate()
                    publisher.wait(timeout=4)
            finally:
                relay.close()
                upstream.close()
