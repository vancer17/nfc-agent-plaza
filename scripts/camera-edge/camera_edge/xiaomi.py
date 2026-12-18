"""米家本地授权导入工具。仅查询所有者已登录的 go2rtc，不接收手机会话或账户密码。"""

import json
import os
import socket
import stat
import subprocess
from http.client import HTTPResponse
from ipaddress import IPv4Address, IPv4Interface
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit

from .config import private_dir
from .sources import QUALITIES, parse_source


def _denied(payload: bytes) -> bool:
    """识别网关返回的明确拒绝。米家登录错误可能被包成 500 和一段 JSON，未知响应允许重试。"""
    message = payload.strip().removeprefix(b"xiaomi: ")
    if message.startswith(b"{"):
        try:
            body = json.loads(message)
        except (ValueError, RecursionError):
            return False
        if not isinstance(body, dict):
            return False
        if body.get("code") in (401, 403):
            return True
        reason = body.get("description") or body.get("message")
        if not isinstance(reason, str):
            return False
        message = reason.strip().encode("ascii", errors="replace")
    return message.lower() in (
        b"401 unauthorized", b"403 forbidden", b"invalid token", b"token expired",
        b"invalid credential", b"login failed",
    )


def inventory(path: Path, user: str, region: str, authorization: str) -> object:
    """只通过本账号的私有 Unix 套接字读取指定账号及地区的相机清单，禁止 HTTP 跳转。"""
    private_dir(path.parent)
    info = path.lstat()
    if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid():
        raise PermissionError("需要本账号持有的本机授权网关")
    params = urlencode({"id": user, "region": region})
    request = (
        f"GET /api/xiaomi?{params} HTTP/1.1\r\nHost: localhost\r\n"
        f"Authorization: Basic {authorization}\r\nConnection: close\r\n\r\n"
    )
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(15)
        client.connect(str(path))
        client.sendall(request.encode("ascii"))
        with HTTPResponse(client) as response:
            response.begin()
            if response.status in (401, 403):
                raise PermissionError("网关授权失败")
            if response.status != 200:
                # v1.10.0 将云端拒绝统一包装为 500，空设备清单返回 404。只分类明确错误。
                reason = response.read(4096).strip()
                if response.status == 404 and reason == b"no sources":
                    return {"sources": []}
                if response.status == 500 and _denied(reason):
                    raise PermissionError("米家授权失败")
                raise OSError("米家设备清单不可用")
            limit = 1024 * 1024
            data = response.read(limit + 1)
            if len(data) > limit:
                raise ValueError("授权清单过大")
            return json.loads(data)


def bind_xiaomi(
    devices: object, *, name: str, account: str, region: str, token: str,
    owner_confirmed: bool, quality: str, channel: int,
) -> dict[str, object]:
    """按精确名称唯一选定授权清单中的一台相机，生成只含本路的私有来源。"""
    if not isinstance(devices, dict) or not isinstance(items := devices.get("sources"), list):
        raise TypeError("无米家相机清单")
    matches = [row for row in items if isinstance(row, dict) and row.get("name") == name]
    if not name.strip() or len(matches) != 1:
        raise ValueError("米家相机名称须唯一匹配")
    item = matches[0]
    if owner_confirmed is not True or item.get("shared") or item.get("isOwner", True) is not True:
        raise PermissionError("仅允许已由所有者确认的设备")
    data: dict[str, object] = {
        "kind": "xiaomi", "url": item.get("url"), "token": token, "owner_confirmed": True
    }
    url = urlsplit(parse_source(data).url)
    if url.username != account or url.password != region:
        raise ValueError("设备与授权账户或地区不符")
    params = dict(parse_qsl(url.query))
    if params.keys() != {"did", "model", "audio"} or quality not in QUALITIES or channel not in (1, 2):
        raise ValueError("不支持的米家相机参数")
    params["subtype"] = quality
    if channel == 2:
        params["channel"] = "2"
    data["url"] = url._replace(query=urlencode(params)).geturl()
    return data


def route_hint(data: dict[str, object]) -> dict[str, object]:
    """对已授权设备查询本机 UDP 选源，不发包、不扫描，仅回报出口类型与网段关系。"""
    source = parse_source(data)
    if source.kind != "xiaomi":
        raise ValueError("需要已确认的米家设备")
    address = IPv4Address(urlsplit(source.url).hostname or "")
    # CS2 的初始 UDP 目标。connect 只让内核选路，不打开媒体会话。
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as probe:
        probe.connect((str(address), 32108))
        local = probe.getsockname()[0]
    try:
        result = subprocess.run(
            ["ip", "-j", "-details", "-4", "address", "show"], timeout=3, check=True,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        )
    except subprocess.SubprocessError:
        raise OSError("无法读取网卡信息") from None
    for link in json.loads(result.stdout):
        for addr in link.get("addr_info", []):
            if addr.get("local") == local:
                network = IPv4Interface((local, addr["prefixlen"])).network
                kind = link.get("linkinfo", {}).get("info_kind", link.get("link_type"))
                return {"udp_source_type": kind, "same_subnet": address in network}
    raise OSError("未找到对应的本地地址")
