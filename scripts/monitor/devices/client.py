"""门店授权内网的 ONVIF 只读客户端。发现只发标准组播，设备查询只联络用户选定的 IPv4。"""

import hashlib
import secrets
import socket
import threading
import time
from base64 import b64encode
from dataclasses import dataclass
from datetime import UTC, datetime
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from io import BytesIO
from ipaddress import IPv4Address, IPv4Network
from urllib.parse import unquote, urlsplit
from uuid import UUID, uuid4
from xml.etree import ElementTree as ET

from defusedxml.ElementTree import iterparse
from defusedxml.common import DefusedXmlException
from requests.auth import HTTPDigestAuth
from requests.utils import parse_dict_header

from ..capture.network import private_ip
from ..onvif.device import DEVICE
from ..onvif.media import MEDIA1, MEDIA2

_SOAP = "http://www.w3.org/2003/05/soap-envelope"
_SCHEMA = "http://www.onvif.org/ver10/schema"
_NETWORK = "http://www.onvif.org/ver10/network/wsdl"
_E = "{*}"
_DISCOVERY = (
    # 常用 ONVIF 发现版本。
    ("http://schemas.xmlsoap.org/ws/2005/04/discovery",
     "http://schemas.xmlsoap.org/ws/2004/08/addressing",
     "urn:schemas-xmlsoap-org:ws:2005:04:discovery"),
    # 兼容使用 OASIS 发现协议的录像机。
    ("http://docs.oasis-open.org/ws-dd/ns/discovery/2009/01",
     "http://www.w3.org/2005/08/addressing",
     "urn:docs-oasis-open-org:ws-dd:ns:discovery:2009:01"),
)
_WSS = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-"
_WSSE = _WSS + "wssecurity-secext-1.0.xsd"
_WSU = _WSS + "wssecurity-utility-1.0.xsd"
_LIMIT = 2 * 1024 * 1024
_AUTH_ERROR = "设备拒绝授权，请检查只读账号、设备时间和 ONVIF 权限。"


class ClientError(ValueError):
    """可安全展示给商户的设备接入错误，不携带底层响应、账号或媒体地址。"""


class _Unsupported(Exception):
    """单个 ONVIF 操作或配置不可用，允许回退其他标准媒体服务。"""


def _xml(payload: bytes) -> ET.Element:
    """仅解析限长 SOAP 1.2 响应，拒绝 DTD、实体、深层结构及多重信封。"""
    depth = 0
    try:
        tree = iterparse(BytesIO(payload), events=("start", "end"), forbid_dtd=True)
        for event, _ in tree:
            depth += 1 if event == "start" else -1
            if depth > 32:
                raise ValueError
        root = tree.root
        if root.tag != f"{{{_SOAP}}}Envelope":
            raise ValueError
        (body,) = root.findall(f"{{{_SOAP}}}Body")
        if len(body) != 1:
            raise ValueError
        return root
    except (ValueError, ET.ParseError, DefusedXmlException, LookupError):
        raise _Unsupported from None


def _uuid(value: str) -> str:
    """厂商固件偶有空值或全零占位标识，此时不能按标识自动复用设备。"""
    try:
        uid = UUID(value.strip().lower())
        return str(uid) if uid.int not in (0, (1 << 128) - 1) else ""
    except ValueError:
        return ""


def _name(value: str, default: str) -> str:
    """只保留可展示的设备标签，禁止将外部 URI 或控制字符放入清单。"""
    label = value.strip()
    if not label or not label.isprintable() or "://" in label:
        return default
    return label[:32]


def _path(path: str) -> bool:
    """设备服务请求只接受绝对路径，不接受控制字符、片段或协议相对地址。"""
    return (
        0 < len(path) <= 1024 and path.startswith("/") and not path.startswith("//")
        and path.isascii() and path.isprintable()
        and all(c not in path for c in (' ', '"', '#', '?', '\\'))
        and unquote(path).isprintable()
    )


def _service(address: str, host: str) -> tuple[int, str, bool]:
    """不跟随设备声称的其他主机、代理地址、带凭据的 URL 或可疑服务端口。"""
    parts = urlsplit(address)
    secure = parts.scheme == "https"
    port = parts.port if parts.port is not None else (443 if secure else 80)
    if (
        not address.isprintable() or len(address) > 1200
        or parts.scheme not in ("http", "https") or parts.hostname != host
        or parts.username is not None or parts.query or parts.fragment
        or not _path(parts.path) or (port < 1024 and port not in (80, 443))
    ):
        raise ValueError
    return port, parts.path, secure


def _probe(version: tuple[str, str, str], message: str, device_type: str) -> bytes:
    """有些早期摄像机仅匹配视频发送端类型，与通用设备类型分开发送。"""
    discovery, address, to = version
    root = ET.Element(f"{{{_SOAP}}}Envelope", {"xmlns:tds": DEVICE, "xmlns:dn": _NETWORK})
    header = ET.SubElement(root, f"{{{_SOAP}}}Header")
    for key, value in (("To", to), ("Action", discovery + "/Probe"), ("MessageID", message)):
        ET.SubElement(header, f"{{{address}}}{key}").text = value
    probe = ET.SubElement(ET.SubElement(root, f"{{{_SOAP}}}Body"), f"{{{discovery}}}Probe")
    ET.SubElement(probe, f"{{{discovery}}}Types").text = device_type
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def _matches(payload: bytes, host: str, requests: dict[str, tuple[str, str, str]]) -> list[dict]:
    """校验响应关联与 UDP 应答来源，仅提取当前请求、同 IP 的 ONVIF 地址和名称。"""
    root = _xml(payload)
    related = root.findtext(f"{{{_SOAP}}}Header/{{*}}RelatesTo", "").strip()
    if related not in requests:
        return []
    ns, addressing, _ = requests[related]
    response = root.find(f"{{{_SOAP}}}Body/{{{ns}}}ProbeMatches")
    if response is None:
        return []
    result = []
    for candidate in response.findall(f"{{{ns}}}ProbeMatch")[:64]:
        scopes = candidate.findtext(f"{{{ns}}}Scopes", "").split()
        if any(s.lower().startswith("onvif://www.onvif.org/hardware/agentplaza-") for s in scopes):
            continue
        name = next((unquote(s.split("/name/", 1)[1]) for s in scopes if "/name/" in s), "")
        uid = candidate.findtext(f"{{{addressing}}}EndpointReference/{{{addressing}}}Address", "")
        for raw in candidate.findtext(f"{{{ns}}}XAddrs", "").split()[:16]:
            try:
                port, path, https = _service(raw, host)
            except ValueError:
                continue
            result.append({"host": host, "port": port, "path": path, "https": https,
                           "uuid": _uuid(uid), "name": _name(name, "ONVIF 设备")})
            break
    return result


def discover(bind: str, network: IPv4Network) -> list[dict]:
    """对站点授权的直联网卡发起一次限时发现，不逐地址查询，不登录，也不拉取视频。"""
    local = IPv4Address(bind)
    if local not in network or not private_ip(local):
        raise ClientError("请选择门店监控网卡。")
    probes = [(version, "tds:Device") for version in _DISCOVERY]
    probes.append((_DISCOVERY[0], "dn:NetworkVideoTransmitter"))
    pending = {}
    devices = {}
    deadline = time.monotonic() + 3.5
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as sock:
            sock.bind((bind, 0))
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_IF, socket.inet_aton(bind))
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_TTL, 1)
            sock.setsockopt(socket.IPPROTO_IP, socket.IP_MULTICAST_LOOP, 0)
            sock.settimeout(0.4)
            for version, device_type in probes:
                message = uuid4().urn
                pending[message] = version
                sock.sendto(_probe(version, message, device_type), ("239.255.255.250", 3702))
            for _ in range(256):
                left = deadline - time.monotonic()
                if left <= 0 or len(devices) >= 64:
                    break
                sock.settimeout(left)
                try:
                    payload, (host, _) = sock.recvfrom(16385)
                except TimeoutError:
                    break
                peer = IPv4Address(host)
                if (len(payload) > 16384 or peer not in network or not private_ip(peer)
                    or peer in (local, network.broadcast_address, network.network_address)):
                    continue
                try:
                    for candidate in _matches(payload, host, pending):
                        key = (host, candidate["port"], candidate["path"])
                        devices.setdefault(key, candidate)
                        if len(devices) >= 64:
                            break
                except _Unsupported:
                    continue
    except OSError:
        raise ClientError("无法在监控网卡发现设备，请检查网络或手动添加。") from None
    return list(devices.values())


def _authorize(header: ET.Element, username: str, password: str) -> None:
    """构造本次只读请求专用的 WSSE UsernameToken 密码摘要，不传明文密码。"""
    nonce = secrets.token_bytes(24)
    created = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    digest = hashlib.sha1(nonce + created.encode() + password.encode()).digest()
    security = ET.SubElement(header, f"{{{_WSSE}}}Security", {f"{{{_SOAP}}}mustUnderstand": "1"})
    token = ET.SubElement(security, f"{{{_WSSE}}}UsernameToken")
    ET.SubElement(token, f"{{{_WSSE}}}Username").text = username
    ET.SubElement(token, f"{{{_WSSE}}}Password",
                  Type=_WSS + "username-token-profile-1.0#PasswordDigest").text = b64encode(digest).decode()
    ET.SubElement(token, f"{{{_WSSE}}}Nonce",
                  EncodingType=_WSS + "soap-message-security-1.0#Base64Binary").text = b64encode(nonce).decode()
    ET.SubElement(token, f"{{{_WSU}}}Created").text = created


def _request(url: str, service: str, method: str, username: str, password: str, token: str) -> bytes:
    """按 ONVIF Media1、Media2 的请求结构查询配置，不申请写入或更改编码设置。"""
    ns = "{" + service + "}"
    root = ET.Element(f"{{{_SOAP}}}Envelope")
    header = ET.SubElement(root, f"{{{_SOAP}}}Header")
    for name, value in (("Action", service + "/" + method), ("MessageID", uuid4().urn), ("To", url)):
        ET.SubElement(header, "{http://www.w3.org/2005/08/addressing}" + name).text = value
    if username:
        _authorize(header, username, password)
    body = ET.SubElement(root, f"{{{_SOAP}}}Body")
    action = ET.SubElement(body, ns + method)
    if method == "GetServices":
        ET.SubElement(action, ns + "IncludeCapability").text = "false"
    elif method == "GetCapabilities":
        ET.SubElement(action, ns + "Category").text = "Media"
    elif method == "GetProfiles" and service == MEDIA2:
        ET.SubElement(action, ns + "Type").text = "All"
    elif method == "GetStreamUri":
        if service == MEDIA1:
            setup = ET.SubElement(action, ns + "StreamSetup")
            ET.SubElement(setup, f"{{{_SCHEMA}}}Stream").text = "RTP-Unicast"
            transport = ET.SubElement(setup, f"{{{_SCHEMA}}}Transport")
            ET.SubElement(transport, f"{{{_SCHEMA}}}Protocol").text = "RTSP"
        else:
            ET.SubElement(action, ns + "Protocol").text = "RTSP"
        ET.SubElement(action, ns + "ProfileToken").text = token
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


class _Session:
    """一次选定设备查询。HTTP 仅使用指定原点，不走代理、不跟随跳转，整个过程共享总时限。"""

    def __init__(self, host: str, port: int, https: bool, username: str, password: str) -> None:
        """每次授权独立维护 Digest 挑战和超时，凭据只保留到查询结束。"""
        self.host = host
        self.port = port
        self.https = https
        self.origin = f"{'https' if https else 'http'}://{host}:{port}"
        self.username = username
        self.password = password
        self.digest: HTTPDigestAuth | None = None
        self.deadline = time.monotonic() + 24
        self.current: socket.socket | None = None

    def expire(self) -> None:
        """在对端慢速回复或 HTTP 头未结束时同样强制终止超时连接。"""
        sock = self.current
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                # 此次请求已经由调用方关闭。
                pass

    def call(self, path: str, service: str, method: str, token: str = "") -> ET.Element:
        """只允许一次设备主动发出的 Digest 挑战，错误或拒绝授权后不重试。"""
        url = self.origin + path
        for attempt in range(2):
            remaining = self.deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError
            transport = HTTPSConnection if self.https else HTTPConnection
            conn = transport(self.host, self.port, timeout=min(3.0, remaining))
            headers = {"Content-Type": f'application/soap+xml; charset=utf-8; action="{service}/{method}"'}
            if self.digest:
                auth = self.digest.build_digest_header("POST", url)
                if not auth:
                    raise ClientError(_AUTH_ERROR)
                headers["Authorization"] = auth
            payload = _request(url, service, method, "" if self.digest else self.username, self.password, token)
            try:
                conn.connect()
                self.current = conn.sock
                conn.request("POST", path, payload, headers)
                response = conn.getresponse()
                if response.status == 401 and not attempt and self.username and not self.digest:
                    challenge = response.getheader("WWW-Authenticate", "")
                    if challenge.lower().startswith("digest ") and len(challenge) < 4096:
                        fields = parse_dict_header(challenge[7:])
                        if not fields.get("realm") or not fields.get("nonce"):
                            raise ClientError(_AUTH_ERROR)
                        self.digest = HTTPDigestAuth(self.username, self.password)
                        # 仅使用 requests 的摘要计算，不走会自动重发和缓存设备响应的 HTTP 会话。
                        self.digest.init_per_thread_state()
                        self.digest._thread_local.chal = fields
                        continue
                if response.status in (401, 403):
                    raise ClientError(_AUTH_ERROR)
                if response.status not in (200, 400, 500):
                    raise _Unsupported
                data = response.read(_LIMIT + 1)
                if len(data) > _LIMIT:
                    raise _Unsupported
            finally:
                self.current = None
                conn.close()
            root = _xml(data)
            body = root.find(f"{{{_SOAP}}}Body")[0]
            if body.tag == f"{{{_SOAP}}}Fault":
                if any(t.strip().split(":")[-1] in ("NotAuthorized", "FailedAuthentication", "InvalidSecurity")
                       for t in body.itertext()):
                    raise ClientError(_AUTH_ERROR)
                raise _Unsupported
            if body.tag != f"{{{service}}}{method}Response":
                raise _Unsupported
            return body
        raise ClientError(_AUTH_ERROR)


def _identity(session: _Session, path: str) -> tuple[str, str]:
    """优先使用端点 UUID，缺失时采用型号与设备序列号摘要。信息不足时禁止自动匹配。"""
    manufacturer = model = serial = identifier = ""
    try:
        info = session.call(path, DEVICE, "GetDeviceInformation")
        manufacturer = info.findtext(_E + "Manufacturer", "").strip()
        model = info.findtext(_E + "Model", "").strip()
        serial = info.findtext(_E + "SerialNumber", "").strip()
        if manufacturer.casefold() == "agent plaza":
            raise ClientError("不能将平台发布的虚拟机位再次接入。")
    except _Unsupported:
        # 部分录像机的只读账户不具备设备信息能力，仍可通过服务端点确认身份。
        pass
    try:
        reference = session.call(path, DEVICE, "GetEndpointReference")
        identifier = _uuid(reference.findtext(_E + "GUID", ""))
    except _Unsupported:
        pass
    if (not identifier and manufacturer and 4 <= len(serial) <= 180 and serial.isprintable()
        and serial.lower() not in ("unknown", "default", "serial", "none", "12345678")
        and len(set(serial)) > 1):
        fields = "\0".join((manufacturer, model, serial))
        identifier = "serial-" + hashlib.sha256(fields.encode()).hexdigest()
    return identifier, _name(manufacturer + " " + model, "ONVIF 设备")


def _services(session: _Session, path: str) -> dict[str, str]:
    """按 GetServices 发现媒体端点，旧设备回退 GetCapabilities，拒绝跨源传递凭据。"""
    services = {}
    try:
        listing = session.call(path, DEVICE, "GetServices")
        for service in listing.findall(_E + "Service")[:128]:
            name = service.findtext(_E + "Namespace", "").strip()
            address = service.findtext(_E + "XAddr", "").strip()
            if name in (MEDIA1, MEDIA2):
                services[name] = address
    except _Unsupported:
        pass
    if not services:
        try:
            caps = session.call(path, DEVICE, "GetCapabilities")
            services[MEDIA1] = caps.findtext(".//{*}Media/{*}XAddr", "").strip()
        except _Unsupported:
            pass
    safe = {}
    for name in (MEDIA2, MEDIA1):
        if name in services:
            try:
                port, target, https = _service(services[name], session.host)
            except ValueError:
                continue
            if port == session.port and https == session.https:
                safe[name] = target
    if not safe:
        raise ClientError("设备未提供同地址、同端口的 ONVIF 媒体服务，请检查设置或手动添加 RTSP。")
    return safe


@dataclass(frozen=True)
class _Profile:
    """录像机通道的一个媒体配置，同一物理视频源可以有多种编码和尺寸。"""

    token: str
    label: str
    pixels: int
    h264: bool


def _profiles(response: ET.Element) -> dict[str, list[_Profile]]:
    """按物理视频源的 SourceToken 分组，忽略未绑定视频源、无编码器或音频专用配置。"""
    groups: dict[str, list[_Profile]] = {}
    for profile in response.findall(_E + "Profiles")[:512]:
        video = profile.find(_E + "VideoSourceConfiguration")
        encoder = profile.find(_E + "VideoEncoderConfiguration")
        if video is None:
            video = profile.find("{*}Configurations/{*}VideoSource")
            encoder = profile.find("{*}Configurations/{*}VideoEncoder")
        if video is None or encoder is None:
            continue
        channel = video.findtext(_E + "SourceToken", "").strip()
        token = profile.get("token", "").strip()
        if (not channel or len(channel) > 180 or "://" in channel or not channel.isprintable()
            or not token or len(token) > 180 or not token.isprintable()):
            continue
        encoding = encoder.findtext(_E + "Encoding", "").upper().replace(".", "")
        if encoding not in ("H264", "H265", "HEVC"):
            continue
        try:
            width = int(encoder.findtext("{*}Resolution/{*}Width", "0"))
            height = int(encoder.findtext("{*}Resolution/{*}Height", "0"))
            if not 0 <= width <= 16384 or not 0 <= height <= 16384:
                continue
        except ValueError:
            continue
        if channel not in groups and len(groups) >= 64:
            continue
        label = video.findtext(_E + "Name") or profile.findtext(_E + "Name", "")
        entries = groups.setdefault(channel, [])
        entries.append(_Profile(token, _name(label, f"通道 {len(groups):02}"), width * height, encoding == "H264"))
    return groups


def _stream(response: ET.Element, host: str) -> str:
    """仅使用同一设备提供的 RTSP 绝对地址，不接受重定向目标、外部凭据和 URI 片段。"""
    address = response.findtext(".//{*}Uri", "").strip()
    try:
        uri = urlsplit(address)
        port = uri.port
    except ValueError:
        raise _Unsupported from None
    if (not address.isascii() or not address.isprintable() or len(address) > 3072
        or any(c in address for c in (" ", "#", "\\"))
        or uri.scheme not in ("rtsp", "rtsps") or uri.hostname != host or uri.username is not None
        or (port is not None and port < 1024 and port not in (554, 322))
        or not unquote(address).isprintable()):
        raise _Unsupported
    return address


def _channels(session: _Session, path: str, service: str) -> list[dict]:
    """先分组再解析每组主辅流，获取 URI 不开启视频，单路无效时不影响其他可用通道。"""
    groups = _profiles(session.call(path, service, "GetProfiles"))
    channels = []
    urls: set[str] = set()
    for key, profiles in groups.items():
        # 同尺寸优先 H.264 以节省边缘 CPU，主、辅选不同尺寸，避免同源重复注册。
        high = max(profiles, key=lambda p: (p.pixels, p.h264))
        low = min(profiles, key=lambda p: (p.pixels, not p.h264))
        channel = {"key": key, "label": high.label}
        for profile in ([high, low] if low.pixels < high.pixels else [high]):
            try:
                response = session.call(path, service, "GetStreamUri", profile.token)
                url = _stream(response, session.host)
            except _Unsupported:
                continue
            if url not in urls:
                channel["sub" if "main" in channel else "main"] = url
                urls.add(url)
        if "main" in channel:
            channels.append(channel)
    return channels


def inspect_device(host: str, port: int, path: str, https: bool, username: str, password: str) -> dict:
    """由边缘管理器核对直连范围后，查询单个已选端点的身份与多通道主辅流，不向前端返回 URI。"""
    try:
        address = IPv4Address(host)
    except ValueError:
        raise ClientError("仅支持门店网络内的 IPv4 地址。") from None
    if (not private_ip(address) or not _path(path) or type(port) is not int
        or (port not in (80, 443) and not 1024 <= port <= 65535)
        or not username.isprintable() or len(username) > 180 or any(c in username for c in ('"', '\\'))
        or len(password) > 1024 or not password.isprintable() or (password and not username)):
        raise ClientError("请检查设备地址、端口和账号信息。")
    session = _Session(host, port, https, username, password)
    timer = threading.Timer(max(0.0, session.deadline - time.monotonic()), session.expire)
    timer.daemon = True
    timer.start()
    try:
        identity, name = _identity(session, path)
        for service, endpoint in _services(session, path).items():
            try:
                channels = _channels(session, endpoint, service)
            except _Unsupported:
                continue
            if channels:
                return {"identity": identity, "name": name, "channels": channels}
        raise ClientError("没有可用的 H.264 或 H.265 视频通道，请检查视频输出设置。")
    except ClientError:
        raise
    except TimeoutError:
        raise ClientError("设备响应超时，请检查网络后重试。") from None
    except (OSError, HTTPException, ValueError, KeyError, TypeError, AttributeError):
        raise ClientError("无法连接设备，请检查设备地址和 ONVIF 服务。") from None
    finally:
        timer.cancel()
