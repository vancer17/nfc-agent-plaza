"""通过内存 WSGI 请求验证双机位 ONVIF 服务的设备隔离、免密只读和输入边界。"""

import unittest
from dataclasses import replace
from io import BytesIO
from ipaddress import IPv4Network
from uuid import uuid4
from xml.etree import ElementTree as ET

from scripts.monitor.onvif.device import DEVICE
from scripts.monitor.onvif.media import MEDIA1, MEDIA2
from scripts.monitor.onvif.model import Device
from scripts.monitor.onvif.service import Application

_SOAP = "http://www.w3.org/2003/05/soap-envelope"
_WS = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-"
_INFO = f'<GetDeviceInformation xmlns="{DEVICE}"/>'
_PATH = "/onvif/device_service"
_PASSWORD = "synthetic-test-only"


def soap(operation: str, header: str = "") -> bytes:
    """构造 SOAP 1.2 测试请求，保留独立的头和操作字段。"""
    return f"""<s:Envelope xmlns:s="{_SOAP}"><s:Header>{header}</s:Header>
        <s:Body>{operation}</s:Body></s:Envelope>""".encode()


class ServiceTests(unittest.TestCase):
    """覆盖同一进程中两个独立端点对客户端暴露的完整请求路径。"""

    def setUp(self) -> None:
        """用模拟局域网地址创建同主机双机位服务。"""
        self.door = Device(
            "door",
            "入口",
            "192.168.60.9",
            19081,
            str(uuid4()),
            (IPv4Network("192.168.60.0/24"),),
        )
        self.area = replace(
            self.door, camera="area", name="区域", port=19082, uuid=str(uuid4())
        )
        self.app = Application([self.door, self.area])

    def request(
        self, raw: bytes, expected: int = 200, **overrides: str
    ) -> tuple[dict[str, str], bytes]:
        """调用实际 WSGI 分派，核对唯一状态、响应头与无口令的响应体。"""
        env = {
            "REMOTE_ADDR": "192.168.60.17",
            "SERVER_PORT": str(self.door.port),
            "HTTP_HOST": "untrusted.invalid:9999",
            "REQUEST_METHOD": "POST",
            "PATH_INFO": _PATH,
            "CONTENT_LENGTH": str(len(raw)),
            "wsgi.input": BytesIO(raw),
            **overrides,
        }
        replies = []

        def start(status: str, headers: list[tuple[str, str]]) -> None:
            """捕获 WSGI 状态行和响应头。"""
            replies.append((int(status.split()[0]), dict(headers)))

        body = b"".join(self.app(env, start))
        ((status, headers),) = replies
        self.assertEqual(status, expected)
        self.assertNotIn("WWW-Authenticate", headers)
        self.assertNotIn(_PASSWORD.encode(), body)
        self.assertNotIn(b"untrusted.invalid", body)
        return headers, body

    def test_independent_identity_and_services(self) -> None:
        """发现引导只返回当前监听端口的地址，各端点具有独立标识与序列号。"""
        serials = set()
        for camera in (self.door, self.area):
            port = str(camera.port)
            _, guid = self.request(
                soap(f'<GetEndpointReference xmlns="{DEVICE}"/>'), SERVER_PORT=port
            )
            self.assertEqual(
                ET.fromstring(guid).findtext(f".//{{{DEVICE}}}GUID"),
                "urn:uuid:" + camera.uuid,
            )
            _, data = self.request(
                soap(
                    f'<GetServices xmlns="{DEVICE}"><IncludeCapability>true</IncludeCapability></GetServices>'
                ),
                SERVER_PORT=port,
            )
            services = ET.fromstring(data).findall(f".//{{{DEVICE}}}Service")
            self.assertEqual(
                {
                    s.findtext(f"{{{DEVICE}}}Namespace"): s.findtext(
                        f"{{{DEVICE}}}XAddr"
                    )
                    for s in services
                },
                {
                    DEVICE: camera.xaddr,
                    MEDIA1: camera.endpoint("media"),
                    MEDIA2: camera.endpoint("media2"),
                },
            )
            self.assertNotIn(b"rtsp://", data)
            _, info = self.request(soap(_INFO), SERVER_PORT=port)
            serial = ET.fromstring(info).findtext(f".//{{{DEVICE}}}SerialNumber")
            self.assertTrue(serial)
            serials.add(serial)
        self.assertEqual(len(serials), 2)

    def test_duplicate_identity_rejected(self) -> None:
        """拒绝会导致录像机混用两个机位的端口、机位或 UUID 冲突。"""
        for field in ("camera", "port", "uuid"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                other = replace(self.area, **{field: getattr(self.door, field)})
                Application([self.door, other])

    def test_legacy_clients(self) -> None:
        """携带已存登录信息的客户端依然能取流，不回显账号且不再发起挑战。"""
        header = f"""<Security xmlns="{_WS}wssecurity-secext-1.0.xsd"><UsernameToken>
            <Username>reader</Username><Password>{_PASSWORD}</Password>
            </UsernameToken></Security>"""
        auth = f'Digest username="reader", response="{_PASSWORD}"'
        request = f"""<GetStreamUri xmlns="{MEDIA1}"><ProfileToken>door-h264</ProfileToken></GetStreamUri>"""
        for wsse, http in (("", ""), (header, ""), ("", auth), (header, auth)):
            _, data = self.request(
                soap(request, wsse),
                HTTP_AUTHORIZATION=http,
                PATH_INFO="/onvif/media_service",
            )
            self.assertIn(b"rtsp://192.168.60.9:8554/door/h264", data)
        self.request(
            soap(request, header),
            403,
            HTTP_AUTHORIZATION=auth,
            PATH_INFO="/onvif/media_service",
            REMOTE_ADDR="192.168.61.17",
        )

    def test_anonymous_capabilities(self) -> None:
        """设备能力与服务列表明确不提供 HTTP Digest 或 WSSE 认证。"""
        for method, fields in (
            ("GetServiceCapabilities", ""),
            ("GetServices", "<IncludeCapability>true</IncludeCapability>"),
        ):
            _, data = self.request(
                soap(f'<{method} xmlns="{DEVICE}">{fields}</{method}>')
            )
            security = ET.fromstring(data).find(f".//{{{DEVICE}}}Security")
            self.assertEqual(
                security.attrib, {"HttpDigest": "false", "UsernameToken": "false"}
            )

    def test_anonymous_profiles(self) -> None:
        """两个机位均可匿名枚举 Media1 和 Media2 码流。"""
        for camera in (self.door, self.area):
            for namespace, kind, codecs in (
                (MEDIA1, "media", ["h264"]),
                (MEDIA2, "media2", ["h264", "h265"]),
            ):
                _, data = self.request(
                    soap(f'<GetProfiles xmlns="{namespace}"/>'),
                    SERVER_PORT=str(camera.port),
                    PATH_INFO=f"/onvif/{kind}_service",
                )
                profiles = ET.fromstring(data).findall(f".//{{{namespace}}}Profiles")
                self.assertEqual(
                    [item.get("token") for item in profiles],
                    [f"{camera.camera}-{codec}" for codec in codecs],
                )

    def test_media_routing(self) -> None:
        """校验媒体路径与命名空间，跨机位请求不得获得播放地址。"""
        operation = f"""<GetStreamUri xmlns="{MEDIA2}"><Protocol>RTSP</Protocol>
            <ProfileToken>door-h265</ProfileToken></GetStreamUri>"""
        path = "/onvif/media2_service"
        self.request(soap(operation), 400, PATH_INFO="/onvif/media_service")
        self.request(
            soap(operation),
            400,
            PATH_INFO=path,
            SERVER_PORT=str(self.area.port),
        )
        _, data = self.request(soap(operation), PATH_INFO=path)
        self.assertEqual(
            ET.fromstring(data).findtext(f".//{{{MEDIA2}}}Uri"),
            "rtsp://192.168.60.9:8554/door/h265",
        )

    def test_rejects_writes(self) -> None:
        """拒绝修改设备、创建用户和写入媒体配置。"""
        for method, namespace, kind in (
            ("SystemReboot", DEVICE, "device"),
            ("CreateUsers", DEVICE, "device"),
            ("SetVideoEncoderConfiguration", MEDIA1, "media"),
            ("DeleteProfile", MEDIA2, "media2"),
        ):
            _, body = self.request(
                soap(f'<{method} xmlns="{namespace}"/>'),
                400,
                PATH_INFO=f"/onvif/{kind}_service",
            )
            self.assertIn(b"ActionNotSupported", body)

    def test_source_and_method_gates(self) -> None:
        """包括公开时钟接口在内，所有方法均限制真实来源和监听端口。"""
        raw = soap(f'<GetSystemDateAndTime xmlns="{DEVICE}"/>')
        _, data = self.request(raw)
        self.assertIn(b"UTCDateTime", data)
        self.request(
            raw, 403, REMOTE_ADDR="192.168.61.10", HTTP_X_FORWARDED_FOR="192.168.60.17"
        )
        self.request(raw, 403, SERVER_PORT="19999")
        self.request(raw, 405, REQUEST_METHOD="GET")

    def test_malformed_messages(self) -> None:
        """空消息、超长报文、异常编码、DTD 和多操作信封应得到协议错误。"""
        for raw in (
            b"",
            b" " * 65537,
            b"<invalid",
            soap(_INFO + _INFO),
            b'<?xml version="1.0" encoding="invalid-codec"?>' + soap(_INFO),
            b"<!DOCTYPE Envelope>" + soap(_INFO),
        ):
            with self.subTest(length=len(raw)):
                _, body = self.request(raw, 400)
                self.assertIn(b"InvalidArgVal", body)
