"""离线验证两个 ONVIF 机位的发现报文、身份、过滤和授权边界，不创建真实网络连接。"""

import socket
import struct
import threading
import unittest
from ipaddress import IPv4Network
from unittest.mock import patch
from uuid import uuid4
from xml.etree import ElementTree as ET

from scripts.monitor.onvif import discovery
from scripts.monitor.onvif.model import Device

# 同一台主机上相互独立的两个测试端点。
_HOST = "192.168.55.2"
_PEER = ("192.168.55.10", 54000)
_ID = "urn:uuid:7e5700cd-7249-4ec3-8500-aee023e7cc28"
_S = "http://www.w3.org/2003/05/soap-envelope"
_D = "http://schemas.xmlsoap.org/ws/2005/04/discovery"
_D11 = "http://docs.oasis-open.org/ws-dd/ns/discovery/2009/01"
_A = "http://schemas.xmlsoap.org/ws/2004/08/addressing"
_A11 = "http://www.w3.org/2005/08/addressing"


def request(
    content: str = "", op: str = "Probe", ns: str = _D, addr: str = _A
) -> bytes:
    """使用不同的命名空间前缀、非默认回复端点及自定义查询条件模拟标准录像机请求。"""
    return f"""<s:Envelope xmlns:s="{_S}" xmlns:w="{addr}" xmlns:x="{ns}">
    <s:Header><w:Action>{ns}/{op}</w:Action><w:MessageID>{_ID}</w:MessageID>
    <w:ReplyTo><w:Address>http://unrelated.example/</w:Address></w:ReplyTo></s:Header>
    <s:Body><x:{op}>{content}</x:{op}></s:Body></s:Envelope>""".encode()


class DiscoveryTests(unittest.TestCase):
    """在同一接口验证独立设备身份和应答行为。"""

    def setUp(self) -> None:
        """从两个虚构设备创建独立应答序列。"""
        net = (IPv4Network("192.168.55.0/24"),)
        self.door = Device("door", "入口", _HOST, 18081, str(uuid4()), net)
        self.area = Device("area", "室内", _HOST, 18082, str(uuid4()), net)
        self.devices = [self.door, self.area]
        self.server = discovery._Responder(self.devices)

    def test_both_discovery_versions_and_video_types(self) -> None:
        """每个 ProbeMatch 独立封装，地址、关联号和机位身份可被严格的 SOAP 客户端识别。"""
        types = '<x:Types xmlns:cam="http://www.onvif.org/ver10/network/wsdl" xmlns:m="http://www.onvif.org/ver10/device/wsdl">cam:NetworkVideoTransmitter m:Device</x:Types>'
        for ns, addr in [(_D, _A), (_D11, _A11), (_D, _A11)]:
            responses = self.server.reply(request(types, ns=ns, addr=addr), _PEER)
            self.assertEqual(2, len(responses))
            for packet, device in zip(responses, self.devices, strict=True):
                self.assertLess(len(packet), 1472)
                self.assertNotIn(b"unrelated", packet)
                root = ET.fromstring(packet)
                header = root.find(f"{{{_S}}}Header")
                self.assertEqual(header.findtext(f"{{{addr}}}RelatesTo"), _ID)
                self.assertEqual(
                    header.findtext(f"{{{addr}}}Action"), ns + "/ProbeMatches"
                )
                item = root.find(
                    f"{{{_S}}}Body/{{{ns}}}ProbeMatches/{{{ns}}}ProbeMatch"
                )
                self.assertEqual(
                    item.findtext(f"{{{addr}}}EndpointReference/{{{addr}}}Address"),
                    "urn:uuid:" + device.uuid,
                )
                self.assertEqual(item.findtext(f"{{{ns}}}XAddrs"), device.xaddr)
                self.assertEqual(
                    item.findtext(f"{{{ns}}}Scopes"), " ".join(device.scopes)
                )

    def test_resolve_specific_and_ignore_others(self) -> None:
        """按 UUID 只定位一个机位，未知设备无回复。"""
        for ns, addr in [(_D, _A), (_D11, _A11)]:
            body = f"<w:EndpointReference><w:Address>urn:uuid:{self.area.uuid}</w:Address></w:EndpointReference>"
            (matched,) = self.server.reply(request(body, "Resolve", ns, addr), _PEER)
            self.assertEqual(
                ET.fromstring(matched).findtext(
                    f".//{{{ns}}}ResolveMatch/{{{ns}}}XAddrs"
                ),
                self.area.xaddr,
            )
            missing = body.replace(self.area.uuid, str(uuid4()))
            self.assertFalse(
                self.server.reply(request(missing, "Resolve", ns, addr), _PEER)
            )

    def test_types_and_scope_boundaries(self) -> None:
        """拒绝伪造命名空间；完整路径段及全部范围须同时匹配。"""
        unknown = (
            '<x:Types xmlns:dn="urn:unrelated">dn:NetworkVideoTransmitter</x:Types>'
        )
        self.assertFalse(self.server.reply(request(unknown), _PEER))
        self.assertEqual(len(self.server.reply(request(), _PEER)), 2)
        for scope, count in [
            ("onvif://www.onvif.org", 2),
            ("onvif://www.onvif.org/type/video", 0),
            ("onvif://www.onvif.org/type/video_encoder", 2),
            (self.door.scopes[1], 1),
            (" ".join((self.area.scopes[1], self.door.scopes[2])), 0),
        ]:
            body = f'<x:Scopes MatchBy="{_D}/rfc3986">{scope}</x:Scopes>'
            self.assertEqual(len(self.server.reply(request(body), _PEER)), count)

    def test_reject_invalid_or_unauthorized_messages(self) -> None:
        """超长报文、文档声明、伪造动作、乱序输入和未授权来源均不能触发回复。"""
        for peer in [("192.168.56.10", 55001), (_PEER[0], 53)]:
            self.assertEqual(self.server.reply(request(), peer), [])
        for packet in [
            b"junk",
            b"<!DOCTYPE doc>" + request(),
            request() + b" " * 8192,
            request().replace(_ID.encode(), b"x" * 200),
            request().replace(b"/Probe</w:Action>", b"/Resolve</w:Action>"),
            request("<a>" * 30 + "</a>" * 30),
            request(op="Hello"),
            request().replace(_ID.encode(), b""),
        ]:
            self.assertEqual(self.server.reply(packet, _PEER), [])

    def test_rate_limit_resets(self) -> None:
        """单来源和总量均受限，过窗口后自动恢复。"""
        with patch.object(discovery.time, "monotonic", return_value=10.0) as mono:
            for i in range(8):
                peer = (f"192.168.55.{i + 10}", 54000)
                for _ in range(8):
                    self.assertEqual(2, len(self.server.reply(request(), peer)))
                self.assertFalse(self.server.reply(request(), peer))
            self.assertFalse(self.server.reply(request(), ("192.168.55.20", 54000)))
            mono.return_value = 11.0
            self.assertEqual(2, len(self.server.reply(request(), _PEER)))

    @unittest.skipUnless(hasattr(socket, "IP_PKTINFO"), "需要 Linux IP_PKTINFO")
    def test_socket_isolation_and_announcements(self) -> None:
        """模拟两个网卡的报文，只向授权网卡请求方单播；上线与下线公告保持端点身份。"""
        stop = threading.Event()
        group = ("239.255.255.250", 3702)
        hosts = iter(["192.168.1.1", _HOST])

        def receive(*_args: int) -> tuple:
            """先投递错误网卡的数据，再投递合法的发现消息并让事件循环收尾。"""
            ip = next(hosts)
            if ip == _HOST:
                stop.set()
            pkt = struct.pack(
                "=I4s4s", 2, socket.inet_aton(ip), socket.inet_aton(group[0])
            )
            return request(), [(socket.IPPROTO_IP, socket.IP_PKTINFO, pkt)], 0, _PEER

        with patch.object(discovery.socket, "socket") as factory:
            sock = factory.return_value.__enter__.return_value
            sock.recvmsg.side_effect = receive
            discovery.run(self.devices, stop)
        emitted = [call.args for call in sock.sendto.call_args_list]
        self.assertEqual(
            [p for _, p in emitted], [group] * 4 + [_PEER] * 2 + [group] * 4
        )
        for data, peer in emitted:
            body = ET.fromstring(data).find(f"{{{_S}}}Body")[0]
            if peer == group:
                self.assertIn(body.tag.split("}")[1], ("Hello", "Bye"))
                self.assertIn(
                    body.findtext(".//{*}Address"),
                    ["urn:uuid:" + d.uuid for d in self.devices],
                )
