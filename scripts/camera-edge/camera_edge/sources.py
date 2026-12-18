"""摄像头私有来源契约。只接受明确登记的局域网设备，输出仅供本机网关装配。"""

import hashlib
import re
from collections.abc import Iterable
from dataclasses import dataclass, field
from ipaddress import ip_address, ip_network
from typing import Literal
from urllib.parse import SplitResult, parse_qsl, quote, unquote, urlencode, urlsplit

from .onvif import stream_uri

# 首版只支持局域网直连与本机受控代理，不解析主机名也不接受链路本地地址。
_NETWORKS = tuple(ip_network(cidr) for cidr in (
    "10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "127.0.0.0/8", "fc00::/7", "::1/128"
))
# go2rtc v1.10.0 对未识别的地区会回落至中国大陆，故必须在调用前限制枚举。
REGIONS = ("cn", "de", "i2", "in", "ru", "sg", "tw", "us")
# 画质选项由设备决定，sd 只是请求，不能据此声明相机支持辅码流。
QUALITIES = ("sd", "hd", "auto", "0", "1", "2", "3", "4", "5")


@dataclass(frozen=True, slots=True)
class Source:
    """已校验的来源。identity 仅用于查重，任何日志和状态均不得序列化私有字段。"""

    kind: Literal["rtsp", "onvif", "xiaomi"]
    identity: str
    url: str = field(repr=False)
    profile: str = field(default="", repr=False)
    username: str = field(default="", repr=False)
    password: str = field(default="", repr=False)
    token: str = field(default="", repr=False)


def _text(value: object, limit: int = 4096) -> str:
    """校验私有字段长度与控制字符，拒绝危险值且不回显输入。"""
    if not isinstance(value, str) or not value or len(value) > limit or not value.isprintable():
        raise ValueError("摄像头私有字段非法")
    return value


def _endpoint(value: object, schemes: tuple[str, ...]) -> SplitResult:
    """校验原始地址与明确的内网目标，排除 URL 歧义及网关模板、参数注入。"""
    url = _text(value)
    try:
        parts = urlsplit(url)
        host = parts.hostname or ""
        address = ip_address(host)
        if parts.port == 0:
            raise ValueError
        if not any(address in network for network in _NETWORKS):
            raise ValueError
        if parts.scheme not in schemes or not url.startswith(parts.scheme + "://"):
            raise ValueError
        if not url.isascii() or any(c in url for c in " #{}\\") or "%" in host:
            raise ValueError
        authority = parts.netloc.rsplit("@", 1)[-1].lower()
        expected = f"[{host}]" if address.version == 6 else host
        if parts.port is not None:
            expected += f":{parts.port}"
        if authority != expected or parts.netloc.count("@") > 1:
            raise ValueError
        if address.version == 6 and parts.scheme == "rtsp" and parts.port is None:
            raise ValueError
        if re.search(r"%(?![a-fA-F0-9]{2})", url) or not unquote(url, errors="strict").isprintable():
            raise ValueError
        if parts.username is not None and not parts.username:
            raise ValueError
        return parts
    except ValueError:
        raise ValueError("设备地址须为有效的局域网或回环 IP 地址") from None


def _digest(*values: str) -> str:
    """以规范化来源键计算查重摘要，不保存口令或将摘要当作持久设备编号。"""
    return hashlib.sha256("\0".join(values).encode()).hexdigest()


def validate_login(account: str, token: str) -> None:
    """限制从授权网关导入的米家账号和令牌格式，禁止模板插值。"""
    if not re.fullmatch(r"[0-9]{1,32}", account):
        raise ValueError("米家账号无效")
    if not re.fullmatch(r"V1:[A-Za-z0-9._~+/%=-]{1,4093}", token):
        raise ValueError("米家授权格式无效")


def _xiaomi(parts: SplitResult, token: str) -> Source:
    """校验已获授权的米家设备引用，绑定设备和镜头，排除临时密钥和未知参数。"""
    account, region = parts.username or "", parts.password or ""
    validate_login(account, token)
    if region not in REGIONS:
        raise ValueError("米家地区无效")
    host = ip_address(parts.hostname or "")
    if host.version != 4 or host.is_loopback or parts.port is not None or parts.path:
        raise ValueError("米家设备须绑定局域网 IPv4 地址")
    try:
        fields = parse_qsl(parts.query, strict_parsing=True, keep_blank_values=True, max_num_fields=6)
    except ValueError:
        raise ValueError("米家设备参数无效") from None
    params = dict(fields)
    if len(params) != len(fields) or params.keys() - {"did", "model", "subdid", "channel", "subtype", "audio"}:
        raise ValueError("米家设备含未知或重复参数")
    did, subdid = params.get("did", ""), params.get("subdid", "")
    if not re.fullmatch(r"[0-9]{1,32}", did) or (
        "subdid" in params and not re.fullmatch(r"[0-9]{1,32}", subdid)
    ):
        raise ValueError("米家设备编号无效")
    if not re.fullmatch(r"[a-zA-Z0-9_-]+\.(camera|cateye|feeder)\.[a-zA-Z0-9._-]+", params.get("model", "")):
        raise ValueError("米家设备型号无效")
    # 上游只有省略 channel 或填入 0 才选择主镜头，不能把 1 传给上游。
    if params.get("channel", "0") not in ("0", "2") or params.get("subtype", "hd") not in QUALITIES:
        raise ValueError("米家镜头或画质无效")
    if params.get("audio", "0") != "0":
        raise ValueError("不可启用音频")
    params["audio"] = "0"
    identity = _digest("xiaomi", region, did, subdid, params.get("channel", "0"))
    return Source("xiaomi", identity, parts._replace(query=urlencode(params)).geturl(), username=account, token=token)


def parse_source(data: dict[str, object]) -> Source:
    """解析单个私有来源文件，不触网。拒绝未知字段、隐式默认账号和未确认授权。"""
    if not isinstance(data, dict):
        raise TypeError("私有来源应为 JSON 对象")
    kind = data.get("kind")
    if kind == "rtsp" and set(data) == {"kind", "url"}:
        parts = _endpoint(data["url"], ("rtsp",))
        port = parts.port or 554
        identity = _digest("rtsp", parts.hostname or "", str(port), parts.path, parts.query)
        return Source("rtsp", identity, parts.geturl())
    if kind == "onvif" and set(data) in (
        {"kind", "url", "profile"}, {"kind", "url", "profile", "username", "password"}
    ):
        parts = _endpoint(data["url"], ("http", "https"))
        if parts.username is not None or not parts.path or parts.query:
            raise ValueError("请指定不含认证信息与查询参数的 ONVIF Media 服务地址")
        profile = _text(data["profile"], 256)
        user = _text(data["username"], 256) if "username" in data else ""
        password = _text(data["password"]) if user else ""
        identity = _digest("onvif", parts.geturl(), profile)
        return Source("onvif", identity, parts.geturl(), profile, user, password)
    if kind == "xiaomi" and set(data) == {"kind", "url", "token", "owner_confirmed"}:
        if data["owner_confirmed"] is not True:
            raise PermissionError("需要米家设备所有者确认授权")
        return _xiaomi(_endpoint(data["url"], ("xiaomi",)), _text(data["token"]))
    raise ValueError("不支持的摄像头来源或字段不完整")


def device_key(source: Source) -> str:
    """区分同地址的米家主设备，多个镜头或子设备可共用同一已登记网关。"""
    parts = urlsplit(source.url)
    return _digest(source.username, parts.password or "", dict(parse_qsl(parts.query))["did"])


def xiaomi_accounts(sources: Iterable[Source]) -> dict[str, str]:
    """为隔离的 go2rtc 配置汇集米家授权，同一账号只允许一份令牌。"""
    accounts: dict[str, str] = {}
    for source in sources:
        if source.kind == "xiaomi" and accounts.setdefault(source.username, source.token) != source.token:
            raise ValueError("同一米家账号的授权不一致")
    return accounts


def resolve(source: Source) -> str:
    """产出私有网关 URI。ONVIF 只使用同一登记设备返回的 RTSP 地址。"""
    if source.kind == "xiaomi":
        return source.url
    uri = source.url
    if source.kind == "onvif":
        media = urlsplit(source.url)
        value = stream_uri(media, source.profile, source.username, source.password)
        try:
            stream = _endpoint(value, ("rtsp",))
        except ValueError:
            raise OSError("ONVIF 返回的媒体地址无效") from None
        if stream.hostname != media.hostname or stream.username is not None:
            raise OSError("ONVIF 媒体地址与登记设备不符")
        if source.username:
            auth = quote(source.username, safe="") + ":" + quote(source.password, safe="")
            stream = stream._replace(netloc=f"{auth}@{stream.netloc}")
        uri = stream.geturl()
    # go2rtc 用第二个井号分隔选项，默认使用 TCP。
    return uri + "#backchannel=0#media=video"
