"""小米摄像头的私有来源契约。仅接受明确确认的设备和只含视频的局域网取流。"""

import hashlib
import re
from dataclasses import dataclass, field
from ipaddress import IPv4Address
from urllib.parse import SplitResult, parse_qsl, urlencode, urlsplit

from .network import private_ip

# go2rtc v1.10.0 对未识别的地区会回落至中国大陆，故必须在调用前限制枚举。
REGIONS = ("cn", "de", "i2", "in", "ru", "sg", "tw", "us")
# 画质选项由设备决定，sd 只是请求，不能据此声明相机支持辅码流。
QUALITIES = ("sd", "hd", "auto", "0", "1", "2", "3", "4", "5")


@dataclass(frozen=True, slots=True)
class Source:
    """已校验的来源。identity 仅用于查重，任何日志和状态均不得序列化私有字段。"""

    identity: str
    url: str = field(repr=False)
    username: str = field(repr=False)
    token: str = field(repr=False)


def _text(value: object, limit: int = 4096) -> str:
    """校验私有字段长度与控制字符，拒绝危险值且不回显输入。"""
    if (
        not isinstance(value, str)
        or not value
        or len(value) > limit
        or not value.isprintable()
    ):
        raise ValueError("摄像头私有字段非法")
    return value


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
    host = IPv4Address(parts.hostname or "")
    if (
        not private_ip(host)
        or parts.netloc != f"{account}:{region}@{host}"
        or parts.path
    ):
        raise ValueError("米家设备须绑定局域网 IPv4 地址")
    try:
        fields = parse_qsl(
            parts.query, strict_parsing=True, keep_blank_values=True, max_num_fields=6
        )
    except ValueError:
        raise ValueError("米家设备参数无效") from None
    params = dict(fields)
    if len(params) != len(fields) or params.keys() - {
        "did",
        "model",
        "subdid",
        "channel",
        "subtype",
        "audio",
    }:
        raise ValueError("米家设备含未知或重复参数")
    did, subdid = params.get("did", ""), params.get("subdid", "")
    if not re.fullmatch(r"[0-9]{1,32}", did) or (
        "subdid" in params and not re.fullmatch(r"[0-9]{1,32}", subdid)
    ):
        raise ValueError("米家设备编号无效")
    if not re.fullmatch(
        r"[a-zA-Z0-9_-]+\.(camera|cateye|feeder)\.[a-zA-Z0-9._-]+",
        params.get("model", ""),
    ):
        raise ValueError("米家设备型号无效")
    # 上游只有省略 channel 或填入 0 才选择主镜头，不能把 1 传给上游。
    if (
        params.get("channel", "0") not in ("0", "2")
        or params.get("subtype", "hd") not in QUALITIES
    ):
        raise ValueError("米家镜头或画质无效")
    if params.get("audio", "0") != "0":
        raise ValueError("不可启用音频")
    params["audio"] = "0"
    identity = _digest("xiaomi", region, did, subdid, params.get("channel", "0"))
    return Source(
        identity,
        parts._replace(query=urlencode(params)).geturl(),
        username=account,
        token=token,
    )


def parse_source(data: dict[str, object]) -> Source:
    """解析固定的私有米家来源，拒绝未知字段、片段和网关模板。"""
    if (
        not isinstance(data, dict)
        or data.get("kind") != "xiaomi"
        or set(data) != {"kind", "url", "token", "owner_confirmed"}
    ):
        raise ValueError("未登记的米家来源")
    if data["owner_confirmed"] is not True:
        raise PermissionError("需要米家设备所有者确认授权")
    url = _text(data["url"])
    if (
        not url.startswith("xiaomi://")
        or not url.isascii()
        or any(c in url for c in " #{}\\")
    ):
        raise ValueError("米家来源地址无效")
    return _xiaomi(urlsplit(url), _text(data["token"]))
