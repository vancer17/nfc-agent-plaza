"""ONVIF 发现边界与媒体查询验收。发现数据包只进内存，SOAP 只使用测试回环监听器。"""

import socket
import threading
import unittest
from contextlib import contextmanager
from io import BytesIO
from ipaddress import IPv4Network
from typing import Iterator
from unittest.mock import patch
from uuid import uuid4
from xml.etree import ElementTree as ET

from scripts.monitor.devices import client
from scripts.monitor.devices.tests import fake_nvr
from scripts.monitor.onvif.discovery import _Responder
from scripts.monitor.onvif.model import Device
from scripts.monitor.onvif.service import Application

_UUID = "cc9392ce-b6e1-4324-8dc5-0403d015ebe5"
_LOCAL = "127.0.0.1"
_PATH = "/onvif/device_service"
_STREAM = "rtsp://127.0.0.1:8554/live/channel1?profile=main&transport=tcp"
_ADDRESS = "192.168.33.20"
_BIND = "192.168.33.2"


@contextmanager
def _server(streams: list[str], *, media: str = fake_nvr.MEDIA2,
            subs: list[str] | None = None, password: str = "") -> Iterator[fake_nvr.Nvr]:
    """设备查询始终指向本机临时端口。仅本测试显式允许回环地址。"""
    with fake_nvr.Nvr((_LOCAL, 0), streams, subs, "viewer" if password else "", password,
                      media=media, identity=_UUID) as nvr:
        thread = threading.Thread(target=nvr.serve_forever, args=(0.01,), daemon=True)
        thread.start()
        try:
            with patch.object(client, "private_ip", return_value=True):
                yield nvr
        finally:
            nvr.shutdown()
            thread.join(timeout=1)


def _inspect(nvr: fake_nvr.Nvr, password: str = "") -> dict:
    """通过完整 HTTP 握手和公开 API 查询当前模拟设备。"""
    return client.inspect_device(_LOCAL, nvr.server_port, _PATH, False, "viewer" if password else "", password)


class ClientDiscoveryTests(unittest.TestCase):
    """从发起发现到应答过滤期间不会尝试登录设备或请求媒体。"""

    def test_multicast_only_checked_peers(self) -> None:
        """只按 ONVIF 类型发现设备，过滤伪造关联、异网、本机和重复响应。"""
        queue = []
        types = []

        def receive(size: int) -> tuple[bytes, tuple[str, int]]:
            """只返回排队的合成包，随后模拟超时。"""
            if queue:
                return queue.pop(0)
            raise TimeoutError

        def send(probe: bytes, target: tuple[str, int]) -> None:
            """模拟有些旧设备使用不同命名空间版本，应答仅有效一次。"""
            self.assertEqual(target, ("239.255.255.250", 3702))
            root = ET.fromstring(probe)
            request = root.find(".//{*}Probe")
            self.assertIsNotNone(request)
            types.append(request.findtext("{*}Types"))
            self.assertNotIn(b"Password", probe)
            ns = request.tag.split("}")[0][1:]
            message = root.find(".//{*}MessageID")
            wsa = message.tag.split("}")[0][1:]
            for host, expected in ((_BIND, _BIND), ("10.12.1.3", "10.12.1.3"),
                                   (_ADDRESS, "127.0.0.1"), (_ADDRESS, _ADDRESS)):
                response = f"""<s:Envelope xmlns:s="{fake_nvr.SOAP}" xmlns:a="{wsa}" xmlns:d="{ns}">
                    <s:Header><a:RelatesTo>{message.text}</a:RelatesTo></s:Header>
                    <s:Body><d:ProbeMatches><d:ProbeMatch>
                    <a:EndpointReference><a:Address>urn:uuid:{_UUID}</a:Address></a:EndpointReference>
                    <d:Scopes>onvif://www.onvif.org/name/Shop%20Recorder</d:Scopes>
                    <d:XAddrs>http://{expected}:8080/onvif/device_service</d:XAddrs>
                    </d:ProbeMatch></d:ProbeMatches></s:Body></s:Envelope>""".encode()
                queue.append((response, (host, 3702)))
                queue.append((response.replace(message.text.encode(), b"stale").replace(b"8080", b"8090"), (host, 3702)))
            queue.append((b"<!DOCTYPE s><s/>", (_ADDRESS, 3702)))

        with patch.object(client.socket, "socket") as create:
            sock = create.return_value.__enter__.return_value
            sock.sendto.side_effect = send
            sock.recvfrom.side_effect = receive
            devices = client.discover(_BIND, IPv4Network("192.168.33.0/24"))
            sock.bind.assert_called_once_with((_BIND, 0))
            sock.setsockopt.assert_any_call(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
            self.assertCountEqual(types, ["tds:Device", "tds:Device", "dn:NetworkVideoTransmitter"])
        self.assertEqual(devices, [{"name": "Shop Recorder", "host": _ADDRESS, "port": 8080,
                                   "path": _PATH, "https": False, "uuid": _UUID}])

    def test_other_plaza_discovery_and_connection(self) -> None:
        """用实际服务的发现和 SOAP 响应核验异机双机位，重复应答去重，未授权机位不可见。"""
        readers = (IPv4Network(_BIND + "/32"),)
        cameras = [
            Device("door", "入口", _ADDRESS, 18081, _UUID, readers),
            Device("area", "区域", _ADDRESS, 18082, str(uuid4()), readers),
        ]
        hidden = Device("cam" + "a" * 16, "未授权", _ADDRESS, 18100, str(uuid4()),
                        (IPv4Network("192.168.33.50/32"),))
        responder = _Responder([*cameras, hidden])
        app = Application([*cameras, hidden])
        queue = []

        def send(probe: bytes, _target: tuple[str, int]) -> None:
            """将组播请求送到同网段另一台广场，由发布端决定读者范围。"""
            queue.extend((raw, (_ADDRESS, 3702)) for raw in responder.reply(probe, (_BIND, 45000)))

        def receive(_size: int) -> tuple[bytes, tuple[str, int]]:
            """所有已授权的机位逐个回应。"""
            if queue:
                return queue.pop(0)
            raise TimeoutError

        with patch.object(client.socket, "socket") as create:
            sock = create.return_value.__enter__.return_value
            sock.sendto.side_effect = send
            sock.recvfrom.side_effect = receive
            found = client.discover(_BIND, IPv4Network("192.168.33.0/24"))
        self.assertEqual([(d["name"], d["uuid"]) for d in found], [(d.name, d.uuid) for d in cameras])

        for candidate, camera in zip(found, cameras, strict=True):
            with patch.object(client, "HTTPConnection") as http:
                connection = http.return_value
                response = connection.getresponse.return_value

                def request(method: str, path: str, body: bytes, _headers: dict) -> None:
                    """沿用真实发布端的端口、读者和服务路径校验，不创建网络连接。"""
                    def start(status: str, _headers: list) -> None:
                        """向客户端交回 SOAP 处理状态。"""
                        response.status = int(status.split()[0])
                    host, port = http.call_args.args
                    self.assertEqual((host, port), (_ADDRESS, camera.port))
                    response.read.return_value = b"".join(app({
                        "SERVER_PORT": str(port), "REMOTE_ADDR": _BIND, "PATH_INFO": path, "REQUEST_METHOD": method,
                        "CONTENT_LENGTH": str(len(body)), "wsgi.input": BytesIO(body),
                    }, start))

                connection.request.side_effect = request
                result = client.inspect_device(candidate["host"], candidate["port"], candidate["path"],
                                               candidate["https"], "", "")
                self.assertTrue(result["virtual"])
                self.assertEqual(result["identity"], camera.uuid)
                self.assertEqual([c["main"] for c in result["channels"]], [camera.stream("h264")])

    def test_outside_network_rejected_before_opening_socket(self) -> None:
        """不允许选择不属于授权网段的网卡或非私网地址。"""
        with patch.object(client.socket, "socket") as create:
            for host in ("10.0.0.1", "127.0.0.1", "192.168.77.1"):
                with self.assertRaises(client.ClientError):
                    client.discover(host, IPv4Network("192.168.33.0/24"))
            create.assert_not_called()


class ClientMediaTests(unittest.TestCase):
    """端到端运行只读 Media1 和 Media2 请求，设备地址与流凭据不回显。"""

    def test_group_by_video_source(self) -> None:
        """同一设备两路视频、各两种画质，不将媒体配置当成独立机位。"""
        streams = [_STREAM, _STREAM.replace("channel1", "channel2")]
        subs = [path.replace("main", "sub") for path in streams]
        for service in (fake_nvr.MEDIA1, fake_nvr.MEDIA2):
            with self.subTest(service=service), _server(streams, subs=subs, media=service, password="test-only") as nvr:
                result = _inspect(nvr, "test-only")
                self.assertEqual(result["identity"], _UUID)
                self.assertEqual(result["name"], "Demo NVR")
                self.assertEqual(result["channels"], [
                    {"key": "ch01", "label": "通道 01", "main": streams[0], "sub": subs[0]},
                    {"key": "ch02", "label": "通道 02", "main": streams[1], "sub": subs[1]},
                ])
                self.assertEqual(nvr.actions.count("GetStreamUri"), 4)
                self.assertTrue(all(op.startswith("Get") for op in nvr.actions))

    def test_authentication_error_stops_immediately(self) -> None:
        """拒绝后不得继续申请通道或再次提交错误的账号密码。"""
        with _server([_STREAM], password="original") as nvr:
            with patch.object(nvr, "authorized", wraps=nvr.authorized) as auth:
                with self.assertRaisesRegex(client.ClientError, "授权") as caught:
                    _inspect(nvr, "invalid-password")
                self.assertEqual(auth.call_count, 1)
                self.assertEqual(nvr.actions, [])
                self.assertNotIn("invalid-password", str(caught.exception))

    def test_digest_challenge_once(self) -> None:
        """设备要求 HTTP Digest 时，仅响应同一设备的挑战，后续 SOAP 使用已协商的授权方式。"""
        original = fake_nvr._Handler.do_POST
        received = []

        def challenge(handler: fake_nvr._Handler) -> None:
            """回环设备发出一次标准挑战并收集后续摘要头。"""
            digest = handler.headers.get("Authorization", "")
            received.append(digest)
            if not digest:
                handler.send_response(401)
                handler.send_header("WWW-Authenticate", 'Digest realm="test", nonce="1234", qop="auth", algorithm=SHA-256')
                handler.end_headers()
                return
            original(handler)

        with _server([_STREAM]) as nvr, patch.object(fake_nvr._Handler, "do_POST", challenge):
            self.assertEqual(_inspect(nvr, "test-pass")["channels"][0]["main"], _STREAM)
        self.assertEqual(received.count(""), 1)
        self.assertIn('username="viewer"', received[1])
        self.assertTrue(all(header.startswith("Digest ") for header in received[1:]))
        self.assertNotIn("test-pass", str(received))

    def test_invalid_and_duplicate_streams_excluded(self) -> None:
        """不访问设备提供的异机地址，跳过无效、重复或携带凭据的流，并保留可用通道。"""
        invalid = [
            "rtsp://10.20.0.1:8554/secret",
            "http://127.0.0.1:8554/bad",
            "rtsp://viewer:password@127.0.0.1:8554/secret",
            "rtsp://127.0.0.1:25/x",
            "rtsp://127.0.0.1:8554/a#output=audio",
            "rtsp://127.0.0.1:8554/a%0a",
        ]
        with _server(invalid + [_STREAM, _STREAM]) as nvr:
            self.assertEqual(_inspect(nvr)["channels"], [{"key": "ch07", "label": "通道 07", "main": _STREAM}])
        with _server(invalid) as nvr, self.assertRaises(client.ClientError) as caught:
            _inspect(nvr)
        self.assertNotIn("secret", str(caught.exception))

    def test_service_origin_guard(self) -> None:
        """设备端点 URL 即使指向另一个本机端口也不可传播当前凭据。"""
        with _server([_STREAM]) as nvr:
            nvr.origin = "http://127.0.0.1:3189"
            with self.assertRaisesRegex(client.ClientError, "同端口"):
                _inspect(nvr)
            self.assertNotIn("GetProfiles", nvr.actions)

    def test_fallback_to_capabilities(self) -> None:
        """兼容只支持 GetCapabilities 的 Media1 录像机。"""
        with _server([_STREAM], media=fake_nvr.MEDIA1) as nvr:
            query = nvr.reply

            def old_device(req: ET.Element) -> ET.Element:
                """旧厂商固件返回空服务清单。"""
                if req.tag.endswith("}GetServices"):
                    return ET.Element(req.tag + "Response")
                return query(req)

            nvr.reply = old_device
            self.assertEqual(_inspect(nvr)["channels"][0]["main"], _STREAM)
            self.assertIn("GetCapabilities", nvr.actions)

    def test_no_redirect_followed(self) -> None:
        """HTTP 302 不会将任何授权信息带到目标服务器。"""
        with _server([_STREAM]) as nvr, _server([_STREAM]) as other:
            original = fake_nvr._Handler.do_POST

            def redirect(handler: fake_nvr._Handler) -> None:
                """只让选中设备返回临时重定向。"""
                if handler.server is other:
                    original(handler)
                    return
                handler.send_response(302)
                handler.send_header("Location", other.origin + _PATH)
                handler.end_headers()

            with patch.object(fake_nvr._Handler, "do_POST", redirect), self.assertRaises(client.ClientError):
                _inspect(nvr, "fixture-password")
            self.assertEqual(other.actions, [])

    def test_forbidden_targets_and_malformed_xml(self) -> None:
        """非法主机、参数、DTD 及嵌套数据在解析前或解析时受到限制。"""
        with patch.object(client, "HTTPConnection") as conn:
            for host, port, path in [("localhost", 8080, _PATH), ("127.0.0.1", 8443, _PATH),
                                     (_ADDRESS, 25, _PATH), (_ADDRESS, 80, "//bad/path")]:
                with self.assertRaises(client.ClientError):
                    client.inspect_device(host, port, path, False, "", "")
            conn.assert_not_called()
        for invalid in [b"<!DOCTYPE x><x/>", b"<x>" * 64 + b"</x>" * 64]:
            with self.assertRaises(client._Unsupported):
                client._xml(invalid)


if __name__ == "__main__":
    unittest.main()
