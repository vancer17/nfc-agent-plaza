"""门店 ONVIF 的 WS-Discovery 应答器。只发布设备服务，不读取视频、录像机凭据或相机授权。"""

import logging
import socket
import struct
import threading
import time
from io import BytesIO
from uuid import uuid4
from xml.etree.ElementTree import Element, ParseError, SubElement, tostring

from defusedxml.common import DefusedXmlException
from defusedxml.ElementTree import iterparse

from .model import Device

_LOG = logging.getLogger(__name__)
# ONVIF 客户端常用 2005/04，较新通用发现客户端也可能使用 2009/01。
_GROUP = ("239.255.255.250", 3702)
_SOAP = "http://www.w3.org/2003/05/soap-envelope"
_OLD = "http://schemas.xmlsoap.org/ws/2005/04/discovery"
_NEW = "http://docs.oasis-open.org/ws-dd/ns/discovery/2009/01"
_A04 = "http://schemas.xmlsoap.org/ws/2004/08/addressing"
_A05 = "http://www.w3.org/2005/08/addressing"
_TO = {
    _OLD: "urn:schemas-xmlsoap-org:ws:2005:04:discovery",
    _NEW: "urn:docs-oasis-open-org:ws-dd:ns:discovery:2009:01",
}
_TYPES = {
    "dn": "http://www.onvif.org/ver10/network/wsdl",
    "tds": "http://www.onvif.org/ver10/device/wsdl",
}
# 单个报文最多 8 KiB，输入过滤在 XML 解析之前执行。
_LIMIT = 8192


def _parse(data: bytes) -> tuple[Element, dict[str, str]]:
    """读取带命名空间的探测请求，保留 Types 所在位置的前缀定义，拒绝 DTD 和深层嵌套。"""
    tree = iterparse(
        BytesIO(data), events=("start-ns", "start", "end"), forbid_dtd=True
    )
    stack: list[dict[str, str]] = [{}]
    pending: dict[str, str] = {}
    types = {}
    for event, value in tree:
        if event == "start-ns":
            prefix, uri = value
            pending[prefix] = uri
        elif event == "start":
            if len(stack) > 16:
                raise ValueError("报文层级过深")
            stack.append(stack[-1] | pending)
            pending.clear()
            if value.tag in (f"{{{_OLD}}}Types", f"{{{_NEW}}}Types"):
                types = stack[-1]
        else:
            stack.pop()
    return tree.root, types


def _scope_match(scope: str, available: tuple[str, ...], rule: str) -> bool:
    """ONVIF 范围按完整路径段匹配，避免 door 误匹配 door2。"""
    if rule == "strcmp0":
        return scope in available
    head, sep, path = scope.partition("://")
    authority, _, rest = path.partition("/")
    if not sep or not authority:
        return False
    prefix = f"{head.lower()}://{authority.lower()}/{rest}".rstrip("/") + "/"
    return any((item.rstrip("/") + "/").startswith(prefix) for item in available)


def _matches(
    body: Element, bindings: dict[str, str], device: Device, ns: str, addr: str
) -> bool:
    """Resolve 只响应精确端点；Probe 要求设备同时满足所有指定类型和范围。"""
    if body.tag == f"{{{ns}}}Resolve":
        endpoint = body.findtext(
            f"{{{addr}}}EndpointReference/{{{addr}}}Address", ""
        ).strip()
        return endpoint.lower() == f"urn:uuid:{device.uuid}".lower()
    for qname in body.findtext(f"{{{ns}}}Types", "").split():
        prefix, _, name = qname.rpartition(":")
        if (bindings.get(prefix), name) not in (
            (_TYPES["dn"], "NetworkVideoTransmitter"),
            (_TYPES["tds"], "Device"),
        ):
            return False
    scopes = body.find(f"{{{ns}}}Scopes")
    if scopes is None or not scopes.text:
        return True
    rule = scopes.get("MatchBy", ns + "/rfc3986")
    if rule not in {
        f"{base}/{kind}" for base in _TO for kind in ("rfc3986", "rfc2396", "strcmp0")
    }:
        return False
    return all(
        _scope_match(scope, device.scopes, rule.rsplit("/", 1)[1])
        for scope in scopes.text.split()
    )


class _Responder:
    """实例序列和请求流量仅限一次进程生命周期。多台设备逐台回包，避免客户端漏读第二项。"""

    def __init__(self, devices: list[Device]) -> None:
        """以启动时间区分实例；端点 UUID 始终取自持久设备登记。"""
        self.devices = devices
        self.instance = str(int(time.time()))
        self.number = 0
        self.window = 0
        self.count = 0
        self.peers: dict[str, int] = {}

    def _message(
        self, device: Device, ns: str, addr: str, kind: str, relates: str = ""
    ) -> bytes:
        """发送标准的 SOAP 1.2 发现消息，唯一回显字段为有界请求编号。"""
        self.number += 1
        root = Element(
            "s:Envelope",
            {
                "xmlns:s": _SOAP,
                "xmlns:a": addr,
                "xmlns:d": ns,
                "xmlns:dn": _TYPES["dn"],
                "xmlns:tds": _TYPES["tds"],
            },
        )
        header = SubElement(root, "s:Header")
        SubElement(header, "a:MessageID").text = "urn:uuid:" + str(uuid4())
        if relates:
            SubElement(header, "a:RelatesTo").text = relates
        anonymous = addr + ("/role/anonymous" if addr == _A04 else "/anonymous")
        SubElement(header, "a:To").text = anonymous if relates else _TO[ns]
        SubElement(header, "a:Action").text = ns + "/" + kind
        SubElement(
            header,
            "d:AppSequence",
            InstanceId=self.instance,
            MessageNumber=str(self.number),
        )
        content = SubElement(SubElement(root, "s:Body"), "d:" + kind)
        if relates:
            content = SubElement(content, "d:" + kind.removesuffix("es"))
        ref = SubElement(content, "a:EndpointReference")
        SubElement(ref, "a:Address").text = "urn:uuid:" + device.uuid
        if kind != "Bye":
            SubElement(
                content, "d:Types"
            ).text = "dn:NetworkVideoTransmitter tds:Device"
            SubElement(content, "d:Scopes").text = " ".join(device.scopes)
            SubElement(content, "d:XAddrs").text = device.xaddr
            SubElement(content, "d:MetadataVersion").text = "1"
        return tostring(root, encoding="utf-8", xml_declaration=True)

    def announce(self, kind: str) -> list[bytes]:
        """按两个协议版本分别发布上线与下线消息，避免依赖客户端轮询。"""
        return [
            self._message(d, n, a, kind)
            for d in self.devices
            for n, a in ((_OLD, _A04), (_NEW, _A05))
        ]

    def reply(self, data: bytes, peer: tuple[str, int]) -> list[bytes]:
        """仅接受授权网段的探测，限制每秒总量和每个来源的请求量。"""
        ip, port = peer
        if port < 1024 or not 0 < len(data) <= _LIMIT:
            return []
        allowed = [d for d in self.devices if d.permits(ip)]
        if not allowed:
            return []
        now = int(time.monotonic())
        if self.window != now:
            self.window = now
            self.count = 0
            self.peers.clear()
        if self.count >= 64 or self.peers.get(ip, 0) >= 8:
            return []
        self.count += 1
        self.peers[ip] = self.peers.get(ip, 0) + 1
        try:
            root, bindings = _parse(data)
        except (ParseError, DefusedXmlException, LookupError, ValueError):
            return []
        body = root.find(f"{{{_SOAP}}}Body")
        header = root.find(f"{{{_SOAP}}}Header")
        if (
            root.tag != f"{{{_SOAP}}}Envelope"
            or header is None
            or body is None
            or len(body) != 1
        ):
            return []
        request = body[0]
        ns, _, kind = request.tag[1:].partition("}")
        if ns not in _TO or kind not in ("Probe", "Resolve"):
            return []
        for addr in (_A04, _A05):
            msg = header.findtext(f"{{{addr}}}MessageID", "").strip()
            if not msg:
                continue
            action = header.findtext(f"{{{addr}}}Action", ns + "/" + kind).strip()
            if action != ns + "/" + kind or len(msg) > 128 or not msg.isprintable():
                return []
            return [
                self._message(d, ns, addr, kind + "Matches", msg)
                for d in allowed
                if _matches(request, bindings, d, ns, addr)
            ]
        return []


def run(
    devices: list[Device], stop: threading.Event, *, ready: threading.Event | None = None,
) -> None:
    """在 Linux 的指定 IPv4 接口上加入发现组。始终仅向请求源单播，绝不转发 ReplyTo。"""
    (host,) = {device.host for device in devices}
    (announce,) = {device.announces for device in devices}
    local = socket.inet_aton(host)
    group = socket.inet_aton(_GROUP[0])
    server = _Responder(devices)
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_PKTINFO, 1)
        # 动态设备只加入发现组，避免两个通配监听争用发往旧机位的单播请求。
        sock.bind(("", _GROUP[1]) if announce else _GROUP)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, group + local)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, local)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
        sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 0)
        sock.settimeout(0.5)
        _LOG.info("ONVIF 发现已启动，设备数 %d", len(devices))
        # 仅限指定读者的动态机位不向整个子网广播名称、UUID 或端口。
        if announce:
            for packet in server.announce("Hello"):
                sock.sendto(packet, _GROUP)
        if ready is not None:
            ready.set()
        while not stop.is_set():
            try:
                data, meta, flags, peer = sock.recvmsg(
                    _LIMIT + 1, socket.CMSG_SPACE(12)
                )
            except TimeoutError:
                continue
            # Linux in_pktinfo 含接口索引、本地接口 IPv4 和原始目的地址；忽略其他接口和广播。
            if flags & socket.MSG_TRUNC or not any(
                level == socket.IPPROTO_IP
                and typ == socket.IP_PKTINFO
                and struct.unpack("=I4s4s", info)[1:]
                in ((local, local), (local, group))
                for level, typ, info in meta
            ):
                continue
            for packet in server.reply(data, peer):
                try:
                    sock.sendto(packet, peer)
                except OSError:
                    break
        if not announce:
            return
        for packet in server.announce("Bye"):
            try:
                sock.sendto(packet, _GROUP)
            except OSError:
                break
