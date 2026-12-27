"""隔离环境验证用 ONVIF 多通道录像机，只返回调用方提供的模拟视频地址，不发起取流。"""

import argparse
import hashlib
import secrets
import socket
import threading
from base64 import b64decode
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from ipaddress import IPv4Address
from urllib.parse import urlsplit
from uuid import UUID, uuid4
from xml.etree import ElementTree as ET

from defusedxml.ElementTree import fromstring

SOAP = "http://www.w3.org/2003/05/soap-envelope"
DEVICE = "http://www.onvif.org/ver10/device/wsdl"
MEDIA1 = "http://www.onvif.org/ver10/media/wsdl"
MEDIA2 = "http://www.onvif.org/ver20/media/wsdl"
SCHEMA = "http://www.onvif.org/ver10/schema"
DISCOVERY = "http://schemas.xmlsoap.org/ws/2005/04/discovery"
ADDRESS = "http://schemas.xmlsoap.org/ws/2004/08/addressing"
GROUP = ("239.255.255.250", 3702)


def _add(parent: ET.Element, ns: str, name: str, value: str = "", **attributes: str) -> ET.Element:
    """构造标准 SOAP 响应字段。"""
    node = ET.SubElement(parent, f"{{{ns}}}{name}", attributes)
    node.text = value
    return node


class Nvr(ThreadingHTTPServer):
    """隔离测试实例，默认提供 Media2 和 Media1 配置。"""

    def __init__(
        self, address: tuple[str, int], streams: list[str], subs: list[str] | None = None,
        username: str = "", password: str = "", *, media: str = MEDIA2, identity: str = "",
    ) -> None:
        """由测试明确提供服务所在 IP、端口及各通道的本地 RTSP 流。"""
        super().__init__(address, _Handler)
        self.origin = f"http://{self.server_address[0]}:{self.server_port}"
        self.identity = UUID(identity).urn if identity else uuid4().urn
        self.username = username
        self.password = password
        self.media = media
        self.actions: list[str] = []
        self.profiles = {f"ch{i:02}-main": uri for i, uri in enumerate(streams, 1)}
        for i, uri in enumerate(subs or [], 1):
            self.profiles[f"ch{i:02}-sub"] = uri

    def authorized(self, root: ET.Element) -> bool:
        """校验模拟 WSSE UsernameToken，无需测试使用实际设备凭据。"""
        if not self.username:
            return True
        token = root.find(".//{*}UsernameToken")
        if token is None or token.findtext("{*}Username") != self.username:
            return False
        nonce = b64decode(token.findtext("{*}Nonce", ""), validate=True)
        created = token.findtext("{*}Created", "").encode()
        sent = b64decode(token.findtext("{*}Password", ""), validate=True)
        digest = hashlib.sha1(nonce + created + self.password.encode()).digest()
        return bool(nonce and created) and secrets.compare_digest(sent, digest)

    def reply(self, request: ET.Element) -> ET.Element:
        """仅模拟信息、服务清单、媒体配置与取流地址查询，记录只读操作供断言。"""
        ns, name = request.tag[1:].split("}")
        self.actions.append(name)
        response = ET.Element(request.tag + "Response")
        if name == "GetEndpointReference":
            _add(response, DEVICE, "GUID", self.identity)
        elif name == "GetDeviceInformation":
            _add(response, DEVICE, "Manufacturer", "Demo")
            _add(response, DEVICE, "Model", "NVR")
            _add(response, DEVICE, "SerialNumber", self.identity[9:])
        elif name == "GetServices":
            service = _add(response, ns, "Service")
            _add(service, ns, "Namespace", self.media)
            _add(service, ns, "XAddr", self.origin + "/onvif/media_service")
        elif name == "GetCapabilities":
            node = _add(_add(response, DEVICE, "Capabilities"), SCHEMA, "Media")
            _add(node, SCHEMA, "XAddr", self.origin + "/onvif/media_service")
        elif name == "GetProfiles" and ns == self.media:
            for token in self.profiles:
                channel, quality = token.split("-")
                profile = _add(response, ns, "Profiles", token=token)
                _add(profile, SCHEMA, "Name", token)
                if ns == MEDIA2:
                    configs = _add(profile, ns, "Configurations")
                    source = _add(configs, ns, "VideoSource", token=channel)
                    encoder = _add(configs, ns, "VideoEncoder", token=token)
                else:
                    source = _add(profile, SCHEMA, "VideoSourceConfiguration", token=channel)
                    encoder = _add(profile, SCHEMA, "VideoEncoderConfiguration", token=token)
                _add(source, SCHEMA, "Name", "通道 " + channel[2:])
                _add(source, SCHEMA, "SourceToken", channel)
                _add(encoder, SCHEMA, "Encoding", "H264")
                size = _add(encoder, SCHEMA, "Resolution")
                _add(size, SCHEMA, "Width", "1920" if quality == "main" else "640")
                _add(size, SCHEMA, "Height", "1080" if quality == "main" else "360")
        elif name == "GetStreamUri" and ns == self.media:
            uri = self.profiles[request.findtext("{*}ProfileToken", "")]
            if ns == MEDIA2:
                _add(response, ns, "Uri", uri)
            else:
                _add(_add(response, ns, "MediaUri"), SCHEMA, "Uri", uri)
        else:
            raise ValueError
        return response

    def answer_discovery(self) -> None:
        """仅在显式指定的隔离测试地址上应答 WS-Discovery，不广播 Hello。"""
        bind = self.server_address[0]
        local = socket.inet_aton(bind)
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind(("", GROUP[1]))
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_ADD_MEMBERSHIP, socket.inet_aton(GROUP[0]) + local)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, local)
            while True:
                data, peer = sock.recvfrom(8192)
                try:
                    probe = fromstring(data, forbid_dtd=True)
                except (ValueError, ET.ParseError, LookupError):
                    continue
                msg = probe.findtext(f".//{{{ADDRESS}}}MessageID")
                if not msg or len(msg) > 128 or probe.find(f".//{{{DISCOVERY}}}Probe") is None:
                    continue
                result = ET.Element(f"{{{SOAP}}}Envelope", {"xmlns:dn": "http://www.onvif.org/ver10/network/wsdl"})
                header = _add(result, SOAP, "Header")
                _add(header, ADDRESS, "RelatesTo", msg)
                _add(header, ADDRESS, "Action", DISCOVERY + "/ProbeMatches")
                matches = _add(_add(result, SOAP, "Body"), DISCOVERY, "ProbeMatches")
                match = _add(matches, DISCOVERY, "ProbeMatch")
                _add(_add(match, ADDRESS, "EndpointReference"), ADDRESS, "Address", self.identity)
                _add(match, DISCOVERY, "Types", "dn:NetworkVideoTransmitter")
                _add(match, DISCOVERY, "Scopes", "onvif://www.onvif.org/name/Demo-NVR")
                _add(match, DISCOVERY, "XAddrs", self.origin + "/onvif/device_service")
                sock.sendto(ET.tostring(result, encoding="utf-8"), peer)


class _Handler(BaseHTTPRequestHandler):
    """接收测试客户端的有界 SOAP 请求。"""

    server: Nvr

    def do_POST(self) -> None:
        """未授权返回拒绝，其他无效操作返回错误，模拟设备本身不发出网络连接。"""
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if not 0 < size < 65536:
                raise ValueError
            message = fromstring(self.rfile.read(size), forbid_dtd=True)
            if not self.server.authorized(message):
                self.send_error(401)
                return
            response = ET.Element(f"{{{SOAP}}}Envelope")
            body = _add(response, SOAP, "Body")
            body.append(self.server.reply(message.find(f"{{{SOAP}}}Body")[0]))
            payload = ET.tostring(response, encoding="utf-8")
        except (ET.ParseError, TypeError, ValueError, IndexError, KeyError, LookupError):
            self.send_error(400)
            return
        self.send_response(200)
        self.send_header("Content-Type", "application/soap+xml")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, format: str, *args: object) -> None:
        """不将测试请求细节写入控制台。"""


def main() -> None:
    """在测试机的独立网络命名空间中运行，必须显式指定视频源。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bind", required=True)
    parser.add_argument("--port", type=int, default=18881)
    parser.add_argument("--stream", action="append", required=True)
    parser.add_argument("--sub", action="append")
    parser.add_argument("--discover", action="store_true")
    parser.add_argument("--username", default="")
    parser.add_argument("--password", default="")
    parser.add_argument("--uuid", default="")
    args = parser.parse_args()
    address = IPv4Address(args.bind)
    if not address.is_private or address.is_unspecified or address.is_link_local:
        parser.error("请使用隔离环境的测试地址")
    if args.sub and len(args.sub) != len(args.stream):
        parser.error("请逐个提供测试用子码流")
    for uri in args.stream + (args.sub or []):
        if urlsplit(uri).hostname != args.bind:
            parser.error("测试地址需要与设备一致")
    with Nvr(
        (args.bind, args.port), args.stream, args.sub, args.username, args.password,
        identity=args.uuid,
    ) as nvr:
        if args.discover:
            threading.Thread(target=nvr.answer_discovery, daemon=True).start()
        nvr.serve_forever()


if __name__ == "__main__":
    main()
