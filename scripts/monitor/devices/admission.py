"""用户选定设备后的只读授权、地址边界及短时通道候选。发现阶段不试密码、不开视频。"""

import json
import secrets
import subprocess
import time
from ipaddress import IPv4Address, IPv4Network
from urllib.parse import unquote, urlsplit, urlunsplit
from uuid import uuid4

from ..live import lan
from . import client, media


class DeviceError(ValueError):
    """仅携带可向本店管理员展示的错误信息。"""

    def __init__(self, message: str, status: int = 422) -> None:
        super().__init__(message)
        self.status = status


def endpoint(uri: str, host: str) -> tuple:
    """媒体必须来自所选设备，不接收 URL 内嵌账号、非 RTSP 协议、模板或跨设备跳转。"""
    try:
        parts = urlsplit(uri)
        port = parts.port
        if (not uri.isascii() or not uri.isprintable() or len(uri) > 4096 or any(c in uri for c in " #\\")
            or not unquote(uri).isprintable() or parts.username is not None or parts.hostname != host
            or parts.scheme not in ("rtsp", "rtsps") or (port is not None and port < 1024 and port not in (554, 322))):
            raise ValueError
        return parts.scheme, host, port or (554 if parts.scheme == "rtsp" else 322), parts.path or "/", parts.query
    except ValueError:
        raise DeviceError("请填写同一设备的 RTSP 地址，账号和密码需单独填写。") from None


def _replace_host(uri: str, host: str) -> str:
    """手工更新地址时保留原设备媒体路径及端口。"""
    parts = urlsplit(uri)
    return urlunsplit(parts._replace(netloc=f"{host}:{parts.port}" if parts.port else host))


class Network:
    """限定一个直连私网，排除本机全部地址和本服务的虚拟出口。"""

    def __init__(self, bind: str | None, *, home: str = "", home_id: str = "", current_id: str = "") -> None:
        """启用换网时，未标记的旧登记仅属于原网络。当前网段由实际网卡推导。"""
        address, ranges = lan.network(bind)
        self.bind = address.split(":")[0]
        self.subnet = IPv4Network(ranges[0])
        self.home = {"subnet": str(IPv4Network(home)), "id": home_id} if home else None
        self.current = {"subnet": str(self.subnet), "id": current_id} if home else None
        self.unidentified = bool(home and home_id and not current_id)
        self.refresh()

    def active(self, device: dict) -> bool:
        """不同网段、同网段不同网关或本机占用了原设备地址时，保留登记但不启用凭据。"""
        return (not self.unidentified and device.get("network", self.home) == self.current
                and (not self.home or device["host"] not in self.own))

    def refresh(self) -> None:
        """操作前确认网卡绑定未漂移，防止换网后继续访问旧网段。"""
        info = json.loads(subprocess.check_output(["ip", "-j", "-4", "address", "show", "up"], timeout=3))
        self.own = {ip["local"] for item in info for ip in item["addr_info"]}
        if not any(ip["local"] == self.bind and ip["prefixlen"] == self.subnet.prefixlen
                   for item in info for ip in item["addr_info"]):
            raise DeviceError("门店网络已变化，请检查边缘主机网卡。", 503)

    def validate(self, host: str) -> str:
        """拒绝回环、跨网段、本机与广播地址。"""
        try:
            address = IPv4Address(host)
            if (address in self.subnet and str(address) not in self.own
                and address not in (self.subnet.network_address, self.subnet.broadcast_address)):
                return str(address)
        except ValueError:
            pass
        raise DeviceError("请使用与边缘主机直连的门店局域网设备 IP。")


def authorize(network: Network, devices: list[dict], request: dict) -> dict:
    """单次授权仅针对显式选定的端点，按稳定硬件标识及来源去重。"""
    if network.unidentified:
        raise DeviceError("门店网络尚未识别，请稍后重试。", 503)
    previous = next((d for d in devices if d["id"] == request.get("deviceId")), {})
    kind = request["kind"]
    if request.get("deviceId") and previous.get("kind") != kind:
        raise DeviceError("设备已变更，请刷新清单。", 409)
    user, password = request["username"], request["password"]
    if (password and not user) or not user.isprintable() or not password.isprintable() or ":" in user:
        raise DeviceError("请检查只读账号和密码。")
    host = request.get("host", previous.get("host"))
    if kind == "rtsp" and not previous:
        try:
            host = urlsplit(request.get("main", "")).hostname
        except ValueError:
            host = ""
    host = network.validate(host)
    active = [d for d in devices if network.active(d)]
    if any(c.get("reader") == host for d in active for c in d["channels"]):
        raise DeviceError("该地址正在接收共享视频，请先解除共享，避免取流回路。")
    device = dict(id=previous.get("id") or "dev" + secrets.token_hex(8), kind=kind, host=host, username=user, password=password)
    if network.current:
        device["network"] = network.current
    if kind == "onvif":
        device.update({k: request.get(k, previous.get(k, default)) for k, default in (
            ("port", 80), ("path", "/onvif/device_service"), ("https", False),
        )})
        device.update(client.inspect_device(host, device["port"], device["path"], device["https"], user, password))
        identity = device["identity"]
        if (previous and (previous["identity"] != identity or (not identity and previous["host"] != host))
            or (request.get("uuid") and identity and not identity.startswith("serial-") and identity != request["uuid"])):
            raise DeviceError("设备身份与登记信息不符，请核对设备。", 409)
        if identity and any(c["uuid"] == identity for d in devices for c in d["channels"]):
            raise DeviceError("不能接入本机共享的通道。", 409)
        if any(d["id"] != device["id"] and d["kind"] == kind and (
            (identity and d["identity"] == identity)
            or (network.active(d) and host == d["host"] and device["port"] == d["port"])
        ) for d in devices):
            raise DeviceError("此设备已登记，请在设备管理中添加通道或重新授权。", 409)
    elif kind == "rtsp":
        original = previous["channels"][0] if previous else request
        channel = {"key": "video", "label": "网络摄像头"}
        for quality in ("main", "sub"):
            if original.get(quality):
                channel[quality] = _replace_host(original[quality], host) if previous else original[quality]
        if "main" not in channel:
            raise DeviceError("请填写主码流地址。")
        device.update(name="RTSP 设备", channels=[channel], identity="")
    else:
        raise DeviceError("接入协议无效。")
    existing = {endpoint(c[q], d["host"]): (d["id"], c["key"], q)
                for d in active for c in d["channels"] for q in c["profiles"]}
    available = []
    for channel in device["channels"]:
        endpoints = [endpoint(channel[q], host) for q in ("main", "sub") if q in channel]
        if len(set(endpoints)) != len(endpoints):
            raise DeviceError("主、子码流不能使用相同地址。")
        if any(key in existing and existing[key][:2] != (device["id"], channel["key"]) for key in endpoints):
            continue
        available.append(channel)
    if not available:
        raise DeviceError("没有可接入的新通道，请检查地址是否重复。", 409)
    device["channels"] = available
    return device


def validate_profiles(device: dict, original: dict, keys: list[str], slots: set[int], *, moved: bool = False) -> list[dict]:
    """仅验证确认接入的通道，逐路限时解码，同一设备改授权时同步核验已登记的通道。"""
    old = {c["key"]: c for c in original.get("channels", [])}
    candidates = {c["key"]: c for c in device["channels"]}
    if (len(keys) != len(set(keys)) or len(keys) > 8 or set(keys) & old.keys()
        or not (keys or old) or not (old.keys() | set(keys)) <= candidates.keys()):
        raise DeviceError("通道已变化，请重新连接并确认选择。", 409)
    if len(keys) > len(slots):
        raise DeviceError("当前门店已达到机位数量上限。")
    changed = moved or any(device[field] != original.get(field) for field in ("username", "password", "host"))
    deadline = time.monotonic() + 80
    result = []
    for key in [*old, *keys]:
        before = old.get(key, {})
        candidate = candidates[key]
        urls = {q: candidate[q] for q in ("main", "sub") if q in candidate}
        if before and keys and not changed and all(before.get(q) == candidate.get(q) for q in ("main", "sub")):
            result.append(before)
            continue
        channel = {**before, **candidate, "profiles": {}, "revision": secrets.token_hex(8)}
        if moved:
            channel["reader"] = ""
        if "sub" not in urls:
            channel.pop("sub", None)
        if not before:
            channel.update(id="cam" + secrets.token_hex(8), uuid=str(uuid4()), slot=min(slots), enabled=True, reader="")
            slots.remove(channel["slot"])
        for quality, url in urls.items():
            remaining = deadline - time.monotonic()
            if remaining < 1:
                raise DeviceError("核验超时，请分批接入。")
            profile = media.sample(media.with_credentials(url, device), timeout=min(10, remaining))
            prior = before.get("profiles", {}).get(quality)
            # 凭据和经核验的同设备 IP 变化不改变标定，画幅或来源变更后禁止沿用旧坐标。
            reuse = (prior and (original["host"] == device["host"] or device["identity"])
                     and _replace_host(before[quality], device["host"]) == url
                     and all(profile[k] == prior[k] for k in ("width", "height")))
            profile["alias"] = prior["alias"] if reuse else secrets.token_hex(16)
            if profile["convert"]:
                profile["raw"] = prior["raw"] if reuse and prior.get("raw") else secrets.token_hex(16)
            channel["profiles"][quality] = profile
        result.append(channel)
    return result
