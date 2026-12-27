"""ONVIF Device Management 只读查询。响应使用固定的虚拟设备身份，不透传真实相机信息。"""

from datetime import UTC, datetime
from xml.etree.ElementTree import Element, SubElement

from . import media
from .model import Device

DEVICE = "http://www.onvif.org/ver10/device/wsdl"
_D = "{" + DEVICE + "}"
_T = "{http://www.onvif.org/ver10/schema}"
SERVICES = {"device": DEVICE, "media": media.MEDIA1, "media2": media.MEDIA2}


def fields(parent: Element, namespace: str, **items: str | int) -> None:
    """按 WSDL 顺序构造一组简单值。"""
    for name, value in items.items():
        SubElement(parent, namespace + name).text = str(value)


def capabilities(d: Device) -> Element:
    """局域网免密只读设备，仅声明支持本地发现，不提供账户管理和设备写入。"""
    c = Element(_D + "Capabilities")
    SubElement(c, _D + "Network", IPVersion6="false", DynDNS="false")
    SubElement(c, _D + "Security", UsernameToken="false", HttpDigest="false")
    SubElement(
        c,
        _D + "System",
        DiscoveryResolve="true",
        DiscoveryBye=str(d.announces).lower(),
        RemoteDiscovery="false",
        FirmwareUpgrade="false",
    )
    return c


def _legacy(parent: Element, d: Device, category: str) -> None:
    """兼容 Media1 客户端的 GetCapabilities，只返回实际提供的服务。"""
    caps = SubElement(parent, _D + "Capabilities")
    if category in ("All", "Device"):
        device = SubElement(caps, _T + "Device")
        fields(device, _T, XAddr=d.xaddr)
        system = SubElement(device, _T + "System")
        fields(
            system,
            _T,
            DiscoveryResolve="true",
            DiscoveryBye=str(d.announces).lower(),
            RemoteDiscovery="false",
            SystemBackup="false",
            SystemLogging="false",
            FirmwareUpgrade="false",
        )
        fields(SubElement(system, _T + "SupportedVersions"), _T, Major=2, Minor=60)
    if category in ("All", "Media"):
        stream = SubElement(caps, _T + "Media")
        fields(stream, _T, XAddr=d.endpoint("media"))
        fields(
            SubElement(stream, _T + "StreamingCapabilities"),
            _T,
            RTPMulticast="false",
            RTP_TCP="false",
            RTP_RTSP_TCP="true",
        )


def _clock(parent: Element) -> None:
    """使用主机 UTC 时钟提供时间校正，时区遵循 POSIX 约定。"""
    dt = SubElement(parent, _D + "SystemDateAndTime")
    now = datetime.now(UTC)
    local = now.astimezone()
    fields(dt, _T, DateTimeType="Manual", DaylightSavings="false")
    fields(
        SubElement(dt, _T + "TimeZone"),
        _T,
        TZ="CST-8" if local.strftime("%z") == "+0800" else "UTC0",
    )
    for name, t in (("UTCDateTime", now), ("LocalDateTime", local)):
        value = SubElement(dt, _T + name)
        fields(
            SubElement(value, _T + "Time"),
            _T,
            Hour=t.hour,
            Minute=t.minute,
            Second=t.second,
        )
        fields(
            SubElement(value, _T + "Date"), _T, Year=t.year, Month=t.month, Day=t.day
        )


def respond(d: Device, req: Element) -> Element:
    """按端点所属机位响应设备查询。写操作和未支持的服务不作成功应答。"""
    name = req.tag.removeprefix(_D)
    result = Element(req.tag + "Response")
    if name == "GetDeviceInformation":
        fields(
            result,
            _D,
            Manufacturer="Agent Plaza",
            Model=f"Virtual Camera {d.camera}",
            FirmwareVersion="1.0",
            SerialNumber="AP-" + d.uuid.replace("-", "")[:16],
            HardwareId="AP-" + d.camera,
        )
    elif name == "GetServices":
        include = req.findtext(_D + "IncludeCapability", "").strip() in ("1", "true")
        for kind, namespace in SERVICES.items():
            service = SubElement(result, _D + "Service")
            fields(service, _D, Namespace=namespace, XAddr=d.endpoint(kind))
            if include:
                SubElement(service, _D + "Capabilities").append(
                    capabilities(d)
                    if kind == "device"
                    else media.capabilities(namespace, d)
                )
            fields(SubElement(service, _D + "Version"), _T, Major=2, Minor=60)
    elif name == "GetServiceCapabilities":
        result.append(capabilities(d))
    elif name == "GetCapabilities":
        _legacy(result, d, req.findtext(_D + "Category", "All").strip() or "All")
    elif name == "GetEndpointReference":
        fields(result, _D, GUID="urn:uuid:" + d.uuid)
    elif name == "GetSystemDateAndTime":
        _clock(result)
    elif name == "GetScopes":
        for uri in d.scopes:
            fields(
                SubElement(result, _D + "Scopes"), _T, ScopeDef="Fixed", ScopeItem=uri
            )
    elif name == "GetDiscoveryMode":
        fields(result, _D, DiscoveryMode="Discoverable")
    elif name == "GetHostname":
        fields(
            SubElement(result, _D + "HostnameInformation"),
            _T,
            FromDHCP="false",
            Name="agent-plaza-" + d.camera,
        )
    elif name == "GetNetworkProtocols":
        for protocol, port in (("HTTP", d.port), ("RTSP", d.rtsp_port)):
            fields(
                SubElement(result, _D + "NetworkProtocols"),
                _T,
                Name=protocol,
                Enabled="true",
                Port=port,
            )
    else:
        raise NotImplementedError
    return result
