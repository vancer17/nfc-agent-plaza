"""米家所有者临时授权。浏览器直接登录独立 go2rtc，边缘进程不接收米家密码和验证码。"""

import argparse
import fcntl
import json
import os
import re
import secrets
import socket
import stat
import sys
from base64 import b64encode
from http.client import HTTPException
from pathlib import Path
from typing import NoReturn
from urllib.parse import parse_qsl, urlsplit

import yaml

from .config import MAX_CONFIG, check_gateway, private_dir, read_private
from .sources import QUALITIES, REGIONS, parse_source, validate_login
from .xiaomi import bind_xiaomi, inventory, route_hint

# 只允许同机浏览器访问临时登录页，后台查询另用私有目录内的 Unix 套接字。
_HOST = "127.0.0.1"
_PORT = 31984
_SOCKET = "api.sock"
_CONFIG = "owner.yaml"
_PASSWORD = "password"


def _template(password: str) -> str:
    """制作固定网关配置，静态页面和米家 API 以外的管理接口不注册。"""
    return f"""app:
  modules: [api, xiaomi]
api:
  listen: "{_HOST}:{_PORT}"
  unix_listen: "{_SOCKET}"
  username: "owner"
  password: "{password}"
  local_auth: true
  allow_paths: ["/", "/api/xiaomi"]
"""


def _create(path: Path, text: str) -> None:
    """以本账号独占方式写入新私有文件，防止覆盖登录结果或现有绑定。"""
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as file:
            file.write(text)
            file.flush()
            os.fsync(file.fileno())
    except OSError:
        path.unlink(missing_ok=True)
        raise


def _read(path: Path) -> str:
    """限长读取本用户的普通授权文件，拒绝符号链接、硬链接和过宽权限。"""
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(fd, "rb") as file:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or
                info.st_nlink != 1 or stat.S_IMODE(info.st_mode) != 0o600):
            raise PermissionError("需要独占授权文件")
        data = file.read(MAX_CONFIG + 1)
        if len(data) > MAX_CONFIG:
            raise ValueError("配置过大")
        return data.decode("utf-8")


def _load(directory: Path) -> tuple[str, str, str]:
    """只接受本工具的原始模板以及 go2rtc 追加的单账号段，不执行任意 YAML。"""
    private_dir(directory)
    password = _read(directory / _PASSWORD).removesuffix("\n")
    if not re.fullmatch(r"[0-9a-f]{48}", password):
        raise ValueError("本地凭据无效")
    text = _read(directory / _CONFIG)
    prefix = _template(password)
    if not text.startswith(prefix):
        raise ValueError("网关模板已变更")
    section = text[len(prefix):]
    if not section:
        return password, "", ""
    if not section.startswith("xiaomi:\n  ") or len(section.splitlines()) != 2 or "${" in section:
        raise ValueError("授权内容异常")
    document = yaml.safe_load(section)
    if not isinstance(document, dict) or set(document) != {"xiaomi"}:
        raise ValueError("授权段异常")
    accounts = document["xiaomi"]
    if not isinstance(accounts, dict) or len(accounts) != 1:
        raise ValueError("需要单一授权账号")
    account, token = next(iter(accounts.items()))
    if not isinstance(account, str) or not isinstance(token, str):
        raise TypeError("授权信息不完整")
    validate_login(account, token)
    return password, account, token


def start(directory: Path, gateway: Path) -> NoReturn:
    """校验二进制与固定配置，在前台运行唯一授权网关，保留已有登录。"""
    gateway = gateway.resolve(strict=True)
    check_gateway(gateway)
    private_dir(directory, create=True)
    lock = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.set_inheritable(lock, True)
    with socket.socket() as probe:
        probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        probe.bind((_HOST, _PORT))
    path = directory / _SOCKET
    if len(os.fsencode(path.absolute())) >= 108:
        raise ValueError("授权套接字路径过长")
    if os.path.lexists(path) and not stat.S_ISSOCK(path.lstat().st_mode):
        raise ValueError("授权套接字路径已占用")
    if not any(os.path.lexists(directory / name) for name in (_PASSWORD, _CONFIG)):
        password = secrets.token_hex(24)
        _create(directory / _PASSWORD, password + "\n")
        _create(directory / _CONFIG, _template(password))
    _load(directory)
    os.chdir(directory)
    # 原生网关错误可能包含第三方响应，避免流向终端或服务日志。直接替换前台进程。
    print(f"所有者授权页 http://{_HOST}:{_PORT}/add.html#xiaomi，账号 owner", flush=True)
    with open(os.devnull, "wb") as sink:
        os.dup2(sink.fileno(), 1)
        os.dup2(sink.fileno(), 2)
    fallback = '{"app":{"modules":["api","xiaomi"]},"api":{"listen":""}}'
    os.execve(gateway, [str(gateway), "-config", fallback, "-config", _CONFIG], {"GOMAXPROCS": "2"})


def provision(
    *, directory: Path, output: Path, previous: Path | None, name: str,
    region: str, quality: str, channel: int, owner_confirmed: bool,
) -> None:
    """用现有授权选择唯一设备，核对更新对象，生成候选文件但不接入业务服务。"""
    private_dir(output.parent)
    password, user, token = _load(directory)
    if not user or owner_confirmed is not True or region not in REGIONS:
        raise PermissionError("尚未取得有效授权")
    auth = b64encode(f"owner:{password}".encode()).decode("ascii")
    devices = inventory(directory / _SOCKET, user, region, auth)
    data = bind_xiaomi(
        devices, account=user, region=region, name=name, token=token,
        quality=quality, channel=channel, owner_confirmed=owner_confirmed,
    )
    source = parse_source(data)
    if previous is not None:
        prior = parse_source(read_private(previous))
        if (prior.username != source.username or prior.identity != source.identity
                or dict(parse_qsl(urlsplit(prior.url).query))["model"]
                != dict(parse_qsl(urlsplit(source.url).query))["model"]):
            raise ValueError("账号、设备、型号或镜头已变更")
    _create(output, json.dumps(data))


def main() -> int:
    """解析授权入口参数，所有错误均按固定类别报告，不回显第三方响应。"""
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    server = commands.add_parser("start", help="启动本机登录页")
    server.add_argument("--directory", type=Path, required=True)
    server.add_argument("--gateway", type=Path, required=True)
    route = commands.add_parser("route", help="只查看已授权相机的本机 UDP 出口类型与网段关系")
    route.add_argument("source", type=Path, help="米家候选或绑定文件")
    select = commands.add_parser("import", help="导入已授权的单个镜头")
    select.add_argument("--directory", type=Path, required=True)
    select.add_argument("--region", choices=REGIONS, required=True)
    select.add_argument("--name", required=True, help="米家显示名，必须唯一")
    select.add_argument("--owner-confirmed", action="store_true", required=True, help="确认该账号为目标设备所有者")
    select.add_argument("--quality", choices=QUALITIES, default="hd", help="请求画质，默认高清主码流（%(default)s）")
    select.add_argument("--channel", type=int, choices=(1, 2), default=1)
    select.add_argument("--previous", type=Path, help="换地址或改名时提供原绑定文件")
    select.add_argument("--output", type=Path, required=True, help="尚不存在的私有候选文件")
    args = parser.parse_args()
    os.umask(0o077)
    try:
        if args.command == "route":
            print(json.dumps(route_hint(read_private(args.source))))
            return 0
        if args.command == "start":
            start(args.directory, args.gateway)
        provision(
            directory=args.directory, output=args.output, previous=args.previous,
            name=args.name, region=args.region, quality=args.quality, channel=args.channel,
            owner_confirmed=args.owner_confirmed,
        )
    except PermissionError:
        print("请核对设备所有权、登录状态、本机权限和网关凭据", file=sys.stderr)
        return 2
    except FileExistsError:
        print("输出文件已存在，拒绝覆盖", file=sys.stderr)
        return 2
    except (OSError, HTTPException, ValueError, TypeError, RecursionError, yaml.YAMLError):
        if args.command == "route":
            print("选路检查失败，请核对米家候选文件、iproute2 和本机路由", file=sys.stderr)
            return 2
        print("操作失败，请核对网关、私有目录、地区、账号、唯一名称与原绑定", file=sys.stderr)
        return 2
    print("已生成受保护的单路候选文件，尚未采集")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
