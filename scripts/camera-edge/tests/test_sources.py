"""以本机 SOAP 夹具验证私有来源校验、ONVIF 认证和单通道 URI 解析边界。"""

import hashlib
import threading
import unittest
from base64 import b64decode
from http.server import BaseHTTPRequestHandler, HTTPServer
from xml.etree import ElementTree as XML

from camera_edge.sources import parse_source, resolve


class SourceTests(unittest.TestCase):
    """检查网关 URL 限制与敏感字段保护。"""

    def test_rtsp_identity_and_options(self) -> None:
        """直接地址不能因认证变化重复拉流，不同码流仍然有各自的标识。"""
        a = parse_source({"kind": "rtsp", "url": "rtsp://test:sample%23pass@192.168.3.4/1?mode=sd"})
        b = parse_source({"kind": "rtsp", "url": "rtsp://192.168.3.4:554/1?mode=sd"})
        c = parse_source({"kind": "rtsp", "url": "rtsp://192.168.3.4:554/2?mode=sd"})
        self.assertEqual(a.identity, b.identity)
        self.assertNotEqual(b.identity, c.identity)
        self.assertNotIn("sample", repr(a))
        self.assertNotIn("192.168", repr(a))
        self.assertEqual(resolve(a), "rtsp://test:sample%23pass@192.168.3.4/1?mode=sd#backchannel=0#media=video")

    def test_forbidden_addresses(self) -> None:
        """拒绝网关选项、模板插值、非局域网地址和歧义 URL，报错不泄漏原文。"""
        for url in (
            "exec:example", "rtsps://127.0.0.1/1", "http://127.0.0.1", "rtsp://8.8.8.8/1", "rtsp://169.254.169.254/1",
            "rtsp://camera.invalid/1", "rtsp://127.0.0.1/1#backchannel=1",
            "rtsp://127.0.0.1/${TEST}", "rtsp://127.0.0.1/{input}", "rtsp://127.0.0.1/%0A",
            "rtsp://bad@127.0.0.1@10.0.0.1/1", "rtsp://[::1]other/1", "rtsp://10.0.0.1:0/a",
            "rtsp://10.0.0.1:98765/1", "rtsp://test:private@:abcd/1", "rtsp://10.0.0.1/\nfoo",
        ):
            with self.subTest(url=url), self.assertRaises(ValueError) as failed:
                parse_source({"kind": "rtsp", "url": url})
            self.assertNotIn(url, str(failed.exception))
        with self.assertRaises(ValueError):
            parse_source({"kind": "rtsp", "url": "rtsp://127.0.0.1/1", "other": True})


class OnvifTests(unittest.TestCase):
    """用真实回环 HTTP 响应检查 ONVIF Media 1 的调用顺序及限制。"""

    def setUp(self) -> None:
        """给每个用例分配独立的 HTTP 服务与返回体队列。"""
        self.calls: list[XML.Element] = []
        self.replies: list[tuple[int, bytes]] = []
        calls, replies = self.calls, self.replies

        class Handler(BaseHTTPRequestHandler):
            """仅记录本机 POST 请求体，并按顺序响应预设的 SOAP 内容。"""

            def do_POST(self) -> None:
                """记录一次设备请求，返回测试响应。"""
                calls.append(XML.fromstring(self.rfile.read(int(self.headers["Content-Length"]))))
                code, body = replies.pop(0)
                self.send_response(code)
                self.send_header("Location", "/forbidden")
                self.end_headers()
                self.wfile.write(body)

            def log_message(self, format: str, *args: object) -> None:
                """测试服务器不记录请求和授权信息。"""

        server = HTTPServer(("127.0.0.1", 0), Handler)
        task = threading.Thread(target=server.serve_forever, args=(0.02,), daemon=True)
        task.start()
        self.addCleanup(server.server_close)
        self.addCleanup(task.join, 2)
        self.addCleanup(server.shutdown)
        self.source = parse_source({
            "kind": "onvif", "profile": "camera&02",
            "url": f"http://127.0.0.1:{server.server_port}/onvif/media_service",
            "username": "test@user", "password": "a:b#c"
        })

    def reply(self, payload: str, status: int = 200) -> None:
        """生成规范的 Media 1 SOAP 响应，不绑定 XML 前缀名。"""
        message = (
            '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" '
            'xmlns:t="http://www.onvif.org/ver10/schema" xmlns:m="http://www.onvif.org/ver10/media/wsdl">'
            f"<s:Body>{payload}</s:Body></s:Envelope>"
        )
        self.replies.append((status, message.encode()))

    def media(self, uri: str) -> None:
        """依次返回两个通道及选中通道的媒体地址。"""
        self.reply('<m:GetProfilesResponse><m:Profiles token="first"/><m:Profiles token="camera&amp;02"/></m:GetProfilesResponse>')
        self.reply(f"<m:GetStreamUriResponse><m:MediaUri><t:Uri>{uri}</t:Uri></m:MediaUri></m:GetStreamUriResponse>")

    def test_channel_selection_and_auth(self) -> None:
        """读取非首个通道，核对用户名摘要、随机数及 URL 转义。"""
        self.media("rtsp://127.0.0.1:8554/camera?channel=2&amp;subtype=1")
        self.assertEqual(resolve(self.source), "rtsp://test%40user:a%3Ab%23c@127.0.0.1:8554/camera?channel=2&subtype=1#backchannel=0#media=video")
        self.assertEqual(len(self.calls), 2)
        self.assertIsNotNone(self.calls[0].find(".//{*}GetProfiles"))
        self.assertEqual(self.calls[1].findtext(".//{*}ProfileToken"), "camera&02")
        self.assertEqual(self.calls[1].findtext(".//{*}Protocol"), "RTSP")
        self.assertNotEqual(*(doc.findtext(".//{*}Nonce") for doc in self.calls))
        for call in self.calls:
            nonce = b64decode(call.findtext(".//{*}Nonce") or "")
            created = (call.findtext(".//{*}Created") or "").encode()
            digest = b64decode(call.findtext(".//{*}Password") or "")
            self.assertEqual(hashlib.sha1(nonce + created + b"a:b#c").digest(), digest)

    def test_authorization_failures(self) -> None:
        """HTTP 认证失败与 SOAP 故障均进入授权状态。"""
        self.replies.append((401, b"secret"))
        self.reply("<s:Fault><s:Code><s:Value>ter:NotAuthorized</s:Value></s:Code></s:Fault>", 500)
        for _ in range(2):
            with self.assertRaises(PermissionError) as fault:
                resolve(self.source)
            self.assertNotIn("secret", str(fault.exception))

    def test_invalid_responses(self) -> None:
        """拒绝重定向、实体文档、错误配置项及重复配置，不发起第二步请求。"""
        self.replies.extend([(302, b""), (200, b'<!DOCTYPE x [<!ENTITY a "x">]><x>&a;</x>')])
        self.reply('<m:GetProfilesResponse><m:Profiles token="other"/></m:GetProfilesResponse>')
        self.reply('<m:GetProfilesResponse><m:Profiles token="camera&amp;02"/><m:Profiles token="camera&amp;02"/></m:GetProfilesResponse>')
        for _ in range(4):
            with self.assertRaises(OSError):
                resolve(self.source)
        self.assertEqual(len(self.calls), 4)

    def test_different_device(self) -> None:
        """网络返回的地址不能跨设备、附加认证或更改网关参数。"""
        for uri in ("rtsp://10.0.0.1/1", "rtsp://other@127.0.0.1/1", "rtsp://127.0.0.1/1#media=audio"):
            self.media(uri)
            with self.assertRaises(OSError):
                resolve(self.source)
