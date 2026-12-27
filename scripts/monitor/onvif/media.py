"""ONVIF 只读媒体服务。一个虚拟设备对应一个视频源，所有地址都指向已有的 RTSP 出口。"""

from xml.etree.ElementTree import Element, SubElement

from .model import Device

# Media1 编码枚举没有 H.265；Media2 通过媒体子类型同时描述两种编码。
MEDIA1 = "http://www.onvif.org/ver10/media/wsdl"
MEDIA2 = "http://www.onvif.org/ver20/media/wsdl"
_TT = "{http://www.onvif.org/ver10/schema}"


def _codecs(namespace: str, d: Device) -> tuple[str, ...]:
    """Media1 只提供兼容 H.264，Media2 仅声明此机位真实存在的路径。"""
    if namespace == MEDIA1:
        return ("h264",)
    if namespace == MEDIA2:
        return d.codecs
    raise NotImplementedError


def _text(node: Element, tag: str, value: str | int) -> None:
    """写入已知字段，交给 XML 库转义设备名称和地址。"""
    SubElement(node, tag).text = str(value)


def _field(request: Element, name: str, *, required: bool = False) -> str | None:
    """只接受直接子节点中的单个非空值，拒绝重复参数、嵌套内容和空令牌。"""
    items = request.findall("{*}" + name)
    if not items and not required:
        return None
    if len(items) != 1 or len(items[0]) or not (value := (items[0].text or "").strip()):
        raise ValueError("媒体参数缺失或不唯一")
    return value


def capabilities(namespace: str, d: Device) -> Element:
    """供 GetServiceCapabilities 和设备 GetServices 共用，只声明 RTSP 内嵌 TCP 单播能力。"""
    ns = "{" + namespace + "}"
    root = Element(
        ns + "Capabilities", SnapshotUri="false", Rotation="false", OSD="false"
    )
    profiles = SubElement(
        root,
        ns + "ProfileCapabilities",
        MaximumNumberOfProfiles=str(len(_codecs(namespace, d))),
    )
    streaming = SubElement(
        root, ns + "StreamingCapabilities", RTPMulticast="false", RTP_RTSP_TCP="true"
    )
    if namespace == MEDIA2:
        profiles.set("ConfigurationsSupported", "VideoSource VideoEncoder")
        streaming.set("RTSPStreaming", "true")
    else:
        streaming.set("RTP_TCP", "false")
    return root


def _resolution(node: Element, d: Device, tag: str = "Resolution") -> None:
    """写入当前视频源的完整分辨率，主画面和兼容输出尺寸相同。"""
    size = SubElement(node, _TT + tag)
    _text(size, _TT + "Width", d.width)
    _text(size, _TT + "Height", d.height)


def _source(node: Element, d: Device, count: int) -> None:
    """写入机位共用的视频源配置，其令牌与物理输入引用分开。"""
    node.set("token", d.camera + "-source")
    _text(node, _TT + "Name", d.name)
    _text(node, _TT + "UseCount", count)
    _text(node, _TT + "SourceToken", d.camera)
    SubElement(
        node, _TT + "Bounds", x="0", y="0", width=str(d.width), height=str(d.height)
    )


def _encoder(node: Element, d: Device, codec: str, v2: bool) -> None:
    """描述固定画质。原始流及 CRF 转码都没有可配置的码率上限，因此不填可选 RateControl。"""
    node.set("token", f"{d.camera}-encoder-{codec}")
    _text(node, _TT + "Name", codec.upper())
    _text(node, _TT + "UseCount", 1)
    _text(node, _TT + "Encoding", codec.upper())
    _resolution(node, d)
    _text(node, _TT + "Quality", 1)
    if v2:
        if codec == "h264" and d.fixed_encoder:
            node.set("GovLength", str(d.fps))
            node.set("Profile", "Baseline")
        return
    if d.fixed_encoder:
        h264 = SubElement(node, _TT + "H264")
        _text(h264, _TT + "GovLength", d.fps)
        _text(h264, _TT + "H264Profile", "Baseline")
    # Media1 要求提供组播字段。未指定地址、端口零、自动启动关闭表示禁用。
    multicast = SubElement(node, _TT + "Multicast")
    addr = SubElement(multicast, _TT + "Address")
    _text(addr, _TT + "Type", "IPv4")
    _text(addr, _TT + "IPv4Address", "0.0.0.0")
    _text(multicast, _TT + "Port", 0)
    _text(multicast, _TT + "TTL", 1)
    _text(multicast, _TT + "AutoStart", "false")
    _text(node, _TT + "SessionTimeout", "PT60S")


def _profile(
    node: Element, d: Device, codec: str, namespace: str, kinds: set[str]
) -> None:
    """Media2 的 Type 控制返回哪些配置。空请求仅枚举名称和令牌，All 返回完整配置。"""
    node.set("token", f"{d.camera}-{codec}")
    node.set("fixed", "true")
    if namespace == MEDIA1:
        _text(node, _TT + "Name", f"{d.name} H264")
        _source(SubElement(node, _TT + "VideoSourceConfiguration"), d, 1)
        _encoder(SubElement(node, _TT + "VideoEncoderConfiguration"), d, codec, False)
        return
    ns = "{" + namespace + "}"
    _text(node, ns + "Name", f"{d.name} {codec.upper()}")
    if not kinds:
        return
    configs = SubElement(node, ns + "Configurations")
    if kinds & {"All", "VideoSource"}:
        _source(SubElement(configs, ns + "VideoSource"), d, len(d.codecs))
    if kinds & {"All", "VideoEncoder"}:
        _encoder(SubElement(configs, ns + "VideoEncoder"), d, codec, True)


def _uri(result: Element, request: Element, namespace: str, uri: str) -> None:
    """只允许 RTSP/TCP 单播。媒体地址固定，不使用调用方提供的网络位置或鉴权内容。"""
    ns = "{" + namespace + "}"
    if namespace == MEDIA2:
        if _field(request, "Protocol", required=True) != "RTSP":
            raise ValueError("不支持的 Media2 传输")
        _text(result, ns + "Uri", uri)
        return
    setup = request.find("{*}StreamSetup")
    if setup is not None:
        transport = setup.find("{*}Transport")
        if _field(setup, "Stream") not in (None, "RTP-Unicast") or (
            transport is not None
            and _field(transport, "Protocol") not in (None, "RTSP", "TCP")
        ):
            raise ValueError("不支持的 Media1 传输")
    media = SubElement(result, ns + "MediaUri")
    _text(media, _TT + "Uri", uri)
    _text(media, _TT + "InvalidAfterConnect", "false")
    _text(media, _TT + "InvalidAfterReboot", "false")
    _text(media, _TT + "Timeout", "PT0S")


def _fixed(node: Element, name: str, value: int) -> None:
    """只读配置在 ONVIF 范围中最小值和最大值相同。"""
    limits = SubElement(node, _TT + name)
    _text(limits, _TT + "Min", value)
    _text(limits, _TT + "Max", value)


def _options(node: Element, d: Device, codec: str | None, v2: bool) -> None:
    """源画幅与编码只读选项。Media2 的码率调整范围为空，零表示无可调目标。"""
    if codec is None:
        bounds = SubElement(node, _TT + "BoundsRange")
        for tag, value in (
            ("X", 0),
            ("Y", 0),
            ("Width", d.width),
            ("Height", d.height),
        ):
            _fixed(bounds, tag + "Range", value)
        _text(node, _TT + "VideoSourceTokensAvailable", d.camera)
    elif v2:
        node.set("FrameRatesSupported", str(d.fps))
        _text(node, _TT + "Encoding", codec.upper())
        _fixed(node, "QualityRange", 1)
        _resolution(node, d, "ResolutionsAvailable")
        _fixed(node, "BitrateRange", 0)
    else:
        _fixed(node, "QualityRange", 1)
        opts = SubElement(node, _TT + "H264")
        _resolution(opts, d, "ResolutionsAvailable")
        if d.fixed_encoder:
            _fixed(opts, "GovLengthRange", d.fps)
        _fixed(opts, "FrameRateRange", d.fps)
        _fixed(opts, "EncodingIntervalRange", 1)
        if d.fixed_encoder:
            _text(opts, _TT + "H264ProfilesSupported", "Baseline")


def respond(d: Device, request: Element) -> Element:
    """处理 Media1/2 只读请求。所有令牌仅在本机位及当前协议的固定集合中解析。"""
    namespace, _, method = request.tag.removeprefix("{").partition("}")
    ns = "{" + namespace + "}"
    result = Element(ns + method + "Response")
    v2 = namespace == MEDIA2
    codecs = _codecs(namespace, d)
    token = _field(
        request,
        "Token" if v2 and method == "GetProfiles" else "ProfileToken",
        required=method in ("GetStreamUri", "GetProfile")
        or method.startswith("GetCompatible"),
    )
    if token is not None:
        codecs = tuple(c for c in codecs if token == f"{d.camera}-{c}")
        if not codecs:
            raise ValueError("未知媒体配置")
    if method == "GetServiceCapabilities":
        result.append(capabilities(namespace, d))
    elif method == "GetProfiles" or (not v2 and method == "GetProfile"):
        tag = ns + ("Profile" if method == "GetProfile" else "Profiles")
        kinds = {(item.text or "").strip() for item in request.findall("{*}Type")}
        for codec in codecs:
            _profile(SubElement(result, tag), d, codec, namespace, kinds)
    elif method == "GetStreamUri":
        _uri(result, request, namespace, d.stream(codecs[0]))
    elif not v2 and method == "GetVideoSources":
        video = SubElement(result, ns + "VideoSources", token=d.camera)
        _text(video, _TT + "Framerate", d.fps)
        _resolution(video, d)
    elif method in (
        "GetAudioSourceConfigurations",
        "GetAudioEncoderConfigurations",
        "GetMetadataConfigurations",
    ) or (not v2 and method == "GetAudioSources"):
        return result
    else:
        _configuration_query(result, d, request, namespace, method, codecs)
    return result


def _configuration_query(
    result: Element,
    d: Device,
    request: Element,
    namespace: str,
    method: str,
    codecs: tuple[str, ...],
) -> None:
    """独立查询视频源或编码配置时重用同一份配置，拒绝不匹配的联合令牌及写操作。"""
    ns = "{" + namespace + "}"
    v2 = namespace == MEDIA2
    single = not v2 and method in (
        "GetVideoSourceConfiguration",
        "GetVideoEncoderConfiguration",
    )
    if not (
        single
        or method
        in (
            "GetVideoSourceConfigurations",
            "GetVideoEncoderConfigurations",
            "GetVideoSourceConfigurationOptions",
            "GetVideoEncoderConfigurationOptions",
        )
        or (
            not v2
            and method
            in (
                "GetCompatibleVideoSourceConfigurations",
                "GetCompatibleVideoEncoderConfigurations",
            )
        )
    ):
        raise NotImplementedError
    config = _field(request, "ConfigurationToken", required=single)
    options = method.endswith("Options")
    tag = ns + (
        "Options" if options else "Configuration" if single else "Configurations"
    )
    if "VideoSource" in method:
        if config not in (None, d.camera + "-source"):
            raise ValueError("未知视频源配置")
        if options:
            _options(SubElement(result, tag), d, None, v2)
        else:
            _source(SubElement(result, tag), d, len(_codecs(namespace, d)))
        return
    if config is not None:
        codecs = tuple(c for c in codecs if config == f"{d.camera}-encoder-{c}")
        if not codecs:
            raise ValueError("未知编码配置")
    for codec in codecs:
        if options:
            _options(SubElement(result, tag), d, codec, v2)
        else:
            _encoder(SubElement(result, tag), d, codec, v2)
