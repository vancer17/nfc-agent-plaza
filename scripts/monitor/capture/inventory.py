"""米家地址刷新。已授权来源独立查询一次清单，只允许原设备更新局域网地址。"""

import hashlib
import json
import os
import secrets
import socket
import stat
import subprocess
import tempfile
import time
from base64 import b64encode
from http.client import HTTPException, HTTPResponse
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit

from .gateway import check_gateway
from .network import normalize_mac
from .sources import Source, parse_source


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
        b"401 unauthorized",
        b"403 forbidden",
        b"invalid token",
        b"token expired",
        b"invalid credential",
        b"login failed",
    )


def inventory(path: Path, user: str, region: str, authorization: str) -> object:
    """只通过本账号的私有 Unix 套接字读取指定账号及地区的相机清单，禁止 HTTP 跳转。"""
    parent = path.parent.lstat()
    if (
        not stat.S_ISDIR(parent.st_mode)
        or parent.st_uid != os.getuid()
        or parent.st_mode & 0o077
    ):
        raise PermissionError("清单目录需为私有目录")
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


class InventoryError(Exception):
    """传给通道监督器的脱敏失败原因，不携带网关响应或私有来源。"""

    def __init__(self, code: str) -> None:
        """保存固定错误码，供监督器区分等待授权、重试和冲突。"""
        super().__init__(code)
        self.code = code


def _source(data: dict[str, object]) -> Source:
    """只接受已由所有者确认的私有米家来源，避免把其他协议交给授权网关。"""
    try:
        source = parse_source(data)
    except PermissionError:
        raise InventoryError("auth_required") from None
    except (ValueError, TypeError):
        raise InventoryError("inventory_invalid") from None
    return source


def inventory_key(data: dict[str, object]) -> str:
    """同账号、同地区和同一授权版本可合并查询，摘要仅供进程内短期去重。"""
    source = _source(data)
    scope = (source.username, urlsplit(source.url).password or "", source.token)
    return hashlib.sha256("\0".join(scope).encode()).hexdigest()


def _query(binary: Path, directory: Path, source: Source) -> object:
    """启动仅监听私有 Unix 套接字的一次性网关，查询完成或失败后立即收回子进程。"""
    path = directory / "api.sock"
    password = secrets.token_hex(24)
    auth = b64encode(f"edge:{password}".encode()).decode("ascii")
    config = {
        "app": {"modules": ["api", "xiaomi"]},
        "api": {
            "listen": "",
            "unix_listen": path.name,
            "allow_paths": ["/api/xiaomi"],
            "username": "edge",
            "password": password,
            "local_auth": True,
        },
        "xiaomi": {source.username: source.token},
    }
    # 令牌只通过匿名内存文件传递。即使该文件读取失败，后备配置也没有任何监听端口。
    fallback = '{"app":{"modules":["api","xiaomi"]},"api":{"listen":""}}'
    with os.fdopen(os.memfd_create("edge-inventory"), "wb") as file:
        file.write(json.dumps(config).encode())
        file.flush()
        fd = file.fileno()
        process = subprocess.Popen(
            [binary, "-config", fallback, "-config", f"/proc/self/fd/{fd}"],
            cwd=directory,
            pass_fds=(fd,),
            env={"GOMAXPROCS": "1"},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    try:
        deadline = time.monotonic() + 3
        while not path.is_socket():
            if process.poll() is not None or time.monotonic() >= deadline:
                raise InventoryError("inventory_unavailable")
            time.sleep(0.02)
        # 省略账号时上游只返回已加载的本地账号列表，不调用云端接口。
        if inventory(path, "", "", auth) != [source.username]:
            raise InventoryError("inventory_invalid")
        return inventory(
            path, source.username, urlsplit(source.url).password or "", auth
        )
    except PermissionError:
        raise InventoryError("auth_required") from None
    finally:
        process.terminate()
        try:
            process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def fetch_inventory(binary: Path, data: dict[str, object]) -> object:
    """用现有授权获取一次地区清单，仅供独立的取流线程调用。"""
    source = _source(data)
    try:
        binary = binary.resolve(strict=True)
        check_gateway(binary)
        with tempfile.TemporaryDirectory(prefix="edge-inventory-") as directory:
            return _query(binary, Path(directory), source)
    except (OSError, HTTPException, ValueError, RecursionError):
        raise InventoryError("inventory_unavailable") from None


def refreshed_source(
    devices: object, data: dict[str, object]
) -> tuple[dict[str, object], str]:
    """匹配原 DID、账号、地区和型号，返回仅替换主机地址的候选及用于本地佐证的 MAC。"""
    source = _source(data)
    # parse_source 会将缺省音频参数规范化。写回时沿用原始查询串，不因规范化改写无关配置。
    previous = urlsplit(str(data["url"]))
    params = dict(parse_qsl(previous.query))
    if not isinstance(devices, dict) or not isinstance(
        rows := devices.get("sources"), list
    ):
        raise InventoryError("inventory_invalid")

    matches = []
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get("url"), str):
            raise InventoryError("inventory_invalid")
        try:
            query = parse_qsl(urlsplit(row["url"]).query, max_num_fields=6)
        except ValueError:
            raise InventoryError("inventory_invalid") from None
        if ("did", params["did"]) in query:
            matches.append(row)
    if not matches:
        raise InventoryError("device_missing")
    if len(matches) != 1:
        raise InventoryError("identity_conflict")
    item = matches[0]
    if item.get("shared", False) is not False or item.get("isOwner", True) is not True:
        raise InventoryError("identity_conflict")
    incoming = urlsplit(_source(dict(data, url=item["url"])).url)
    fields = dict(parse_qsl(incoming.query))
    if (
        incoming.username != previous.username
        or incoming.password != previous.password
        or fields != {"did": params["did"], "model": params["model"], "audio": "0"}
    ):
        raise InventoryError("identity_conflict")

    # go2rtc v1.10.0 的 info 与 url 同时带地址，不能混用不一致的记录。
    prefix = f"ip: {incoming.hostname}, mac: "
    info = item.get("info")
    if not isinstance(info, str) or not info.startswith(prefix):
        raise InventoryError("address_conflict")
    try:
        mac = normalize_mac(info.removeprefix(prefix))
    except ValueError:
        raise InventoryError("address_conflict") from None
    for other in rows:
        if other is item:
            continue
        if urlsplit(other["url"]).hostname == incoming.hostname:
            raise InventoryError("address_conflict")
        other_info = other.get("info")
        if isinstance(other_info, str):
            try:
                other_mac = normalize_mac(other_info.partition(", mac: ")[2])
            except ValueError:
                continue
            if mac == other_mac:
                raise InventoryError("address_conflict")

    # 网关清单只标识主设备，保留本地原绑定的子设备、镜头、画质、禁音和账号配置。
    result = dict(data, url=previous._replace(netloc=incoming.netloc).geturl())
    if _source(result).identity != source.identity:
        raise InventoryError("identity_conflict")
    return result, mac
