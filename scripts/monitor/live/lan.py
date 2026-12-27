"""门店局域网只读出口。部署时投影现有本机端点，运行时独立于工作台、分析和相机授权。"""

import argparse
import json
import os
import re
import stat
import subprocess
import tempfile
from ipaddress import IPv4Address, IPv4Interface, IPv4Network
from pathlib import Path

from ..capture.network import private_ip
from ..capture.service import read_private, routes
from ..ports import port as checked_port
from .deploy import BASE, LIVE
from .encoder import channels

# 二进制由管理员安装到非用户可写目录，服务不访问部署用户的家目录。
PORT = 8554
BINARY = "mediamtx-v1.23.0"
UNIT = "plaza-live-lan-rtsp.service"
LOCAL = "plaza-live-rtsp-loopback"


def network(
    bind: str | None, readers: list[str] | None = None, port: int = PORT
) -> tuple[str, list[str]]:
    """默认允许绑定地址的直连私网。显式指定读者时只允许缩小该范围。"""
    devices = json.loads(
        subprocess.check_output(
            ["ip", "-j", "-4", "address", "show", "up", "scope", "global"], timeout=3
        )
    )
    # 仅在默认网卡及其私网 IPv4 唯一时自动选择，不把其它网卡一起开放。
    if bind is None:
        routes_v4 = json.loads(
            subprocess.check_output(
                ["ip", "-j", "-4", "route", "show", "default"], timeout=3
            )
        )
        (default,) = {route["dev"] for route in routes_v4}
        devices = [device for device in devices if device["ifname"] == default]
    (interface,) = [
        IPv4Interface((item["local"], item["prefixlen"]))
        for device in devices
        for item in device.get("addr_info", [])
        if (bind is None or item.get("local") == bind)
        and private_ip(IPv4Address(item["local"]))
    ]
    address, subnet = interface.ip, interface.network
    allowed = [subnet] if readers is None else [IPv4Network(item) for item in readers]
    if not allowed or any(
        not net.subnet_of(subnet)
        or not private_ip(net.network_address)
        or not private_ip(net.broadcast_address)
        for net in allowed
    ):
        raise ValueError("只允许直连的私网范围")
    if not 1024 <= port <= 65535:
        raise ValueError("RTSP 端口无效")
    return f"{address}:{port}", [str(net) for net in allowed]


def sources(home: Path, cameras: list[str]) -> dict[str, str]:
    """仅允许选中的既有回环路径。分别复用同一转码发布和同一 go2rtc 别名。"""
    if not cameras or len(set(cameras)) != len(cameras):
        raise ValueError("机位为空或重复")
    mapping = routes(home / "capture")
    inputs = {item.name: item.source for item in channels(home / "encoder.json")}
    relay = read_private(home / "relay.json")
    address = relay["rtspAddress"]
    if not isinstance(address, str) or not re.fullmatch(r"127\.0\.0\.1:[1-9][0-9]{3,4}", address):
        raise ValueError("中继地址无效")
    checked_port(int(address.split(":")[1]), "relay.port")
    result = {}
    for name in cameras:
        route = mapping[name]
        raw = f"rtsp://127.0.0.1:{route.port}/{route.path}"
        if inputs[name] != raw or relay["paths"][name]["source"] != "publisher":
            raise ValueError("内部机位不一致")
        (acl,) = [
            a
            for a in relay["authInternalUsers"]
            if a["permissions"] == [{"action": "read", "path": name}]
            and a["ips"] == ["127.0.0.1"]
        ]
        if not re.fullmatch(r"[A-Za-z0-9_-]+", acl["user"]) or not re.fullmatch(
            "[0-9a-f]{48}", acl["pass"]
        ):
            raise ValueError("内部读取权限无效")
        result[f"{name}/h264"] = f"rtsp://{acl['user']}:{acl['pass']}@{address}/{name}"
        result[f"{name}/h265"] = raw
    return result


def configuration(
    home: Path,
    cameras: list[str],
    bind: str | None,
    readers: list[str] | None,
    port: int = PORT,
) -> dict:
    """只开匿名只读的 RTSP/TCP 出口。每个媒体路径在首位读者到达时才订阅本机。"""
    listen, ips = network(bind, readers, port)
    streams = sources(home, cameras)
    return {
        "rtspAddress": listen,
        "rtspTransports": ["tcp"],
        "logLevel": "error",
        "api": False,
        "metrics": False,
        "pprof": False,
        "playback": False,
        "rtmp": False,
        "hls": False,
        "webrtc": False,
        "srt": False,
        "moq": False,
        "authMethod": "internal",
        "authInternalUsers": [
            {
                "user": "any",
                "ips": ips,
                "permissions": [{"action": "read", "path": name} for name in streams],
            }
        ],
        "pathDefaults": {
            "sourceOnDemand": True,
            "sourceOnDemandStartTimeout": "15s",
            "sourceOnDemandCloseAfter": "10s",
            "rtspTransport": "tcp",
            "maxReaders": 6,
        },
        "paths": {name: {"source": value} for name, value in streams.items()},
    }


def unit(file: Path) -> str:
    """systemd 仅向临时专用用户投递导出配置；单独启动、失败重启，停止整组时同步停止。"""
    if not re.fullmatch(r"/[a-zA-Z0-9_./+-]+", str(file)):
        raise ValueError("服务配置路径无效")
    return f"""[Unit]
Description=Agent Plaza read-only LAN RTSP
PartOf=plaza-live.target
After=network.target plaza-live-capture.service plaza-live-relay.service
StartLimitIntervalSec=0

[Service]
Type=exec
DynamicUser=yes
LoadCredential=lan.yml:{file}
ExecStartPre=/usr/local/lib/nfc-agent-plaza/{BINARY} --validate-conf=%d/lan.yml
ExecStart=/usr/local/lib/nfc-agent-plaza/{BINARY} %d/lan.yml
Restart=always
RestartSec=5s
TimeoutStopSec=10s
UMask=0077
LimitCORE=0
NoNewPrivileges=yes
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectSystem=strict
ProtectKernelModules=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
RestrictAddressFamilies=AF_INET AF_UNIX AF_NETLINK
CapabilityBoundingSet=
StandardOutput=null
StandardError=null

[Install]
WantedBy=plaza-live.target
"""


def local_units(bind: str) -> dict[str, str]:
    """可选的 WSL 宿主机入口。原样传递 RTSP/TCP，复用同一个只读出口及共享订阅。"""
    return {
        f"{LOCAL}.socket": f"""[Unit]
Description=Agent Plaza local RTSP access for WSL host
PartOf={UNIT}
After={UNIT}

[Socket]
ListenStream=127.0.0.1:{PORT}
NoDelay=true

[Install]
WantedBy={UNIT}
""",
        f"{LOCAL}.service": f"""[Unit]
Description=Agent Plaza local RTSP forwarding
PartOf={LOCAL}.socket
After={UNIT}
BindsTo={UNIT}

[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd --connections-max=16 --exit-idle-time=30s {IPv4Address(bind)}:{PORT}
DynamicUser=yes
ProtectHome=yes
ProtectSystem=strict
PrivateTmp=yes
PrivateDevices=yes
NoNewPrivileges=yes
RestrictNetworkInterfaces=lo
RestrictAddressFamilies=AF_INET AF_UNIX AF_NETLINK
CapabilityBoundingSet=
LimitCORE=0
""",
    }


def save(path: Path, content: str, validator: Path | None = None) -> None:
    """受限目录内先写临时文件，配置须通过实际 MediaMTX 离线校验后再原子替换。"""
    with tempfile.NamedTemporaryFile(
        mode="w", dir=path.parent, suffix=".yml", delete=False
    ) as f:
        temp = Path(f.name)
        try:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
            if validator is not None:
                subprocess.run(
                    [str(validator), f"--validate-conf={temp}"],
                    check=True,
                    timeout=8,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                )
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def prepare(
    home: Path,
    cameras: list[str],
    bind: str | None,
    readers: list[str] | None,
    validator: Path,
) -> None:
    """幂等装配免密出口并替换旧录像机配置，交付文件不含内部访问材料。"""
    dest = home / "lan"
    dest.mkdir(exist_ok=True, mode=0o700)
    for folder in (home, dest):
        info = folder.lstat()
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
        ):
            raise PermissionError("部署目录不安全")
    path = dest / "mediamtx.json"
    cfg = configuration(home, cameras, bind, readers)
    bind = cfg["rtspAddress"].split(":")[0]
    urls = [f"rtsp://{cfg['rtspAddress']}/{name}" for name in cfg["paths"]]
    local_urls = [url.replace(bind, "127.0.0.1", 1) for url in urls]
    service = unit(path)
    save(path, json.dumps(cfg), validator)
    save(
        dest / "局域网取流.txt",
        "\n".join(
            [
                "局域网只读视频 · RTSP/TCP · 免密",
                "",
                *urls,
                "",
                "Windows 本机核查（需启动回环转发单元）",
                *local_urls,
                "",
            ]
        ),
    )
    save(dest / UNIT, service)
    for name, text in local_units(bind).items():
        save(dest / name, text)


def main() -> None:
    """生成可独立安装的出口，绝不重启原服务或输出秘密。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--bind", help="指定本机局域网 IPv4，缺省使用默认网卡的唯一私网地址"
    )
    parser.add_argument(
        "--allow",
        action="append",
        help="允许的读者 IP 或 CIDR，可重复，默认使用绑定地址所在的直连私网",
    )
    parser.add_argument("cameras", nargs="+")
    args = parser.parse_args()
    if os.getuid() == 0:
        raise PermissionError("请以部署用户执行")
    os.umask(0o077)
    prepare(
        LIVE,
        args.cameras,
        args.bind,
        args.allow,
        BASE / BINARY / "mediamtx",
    )
    print("已校验并生成局域网 RTSP 配置和单元。未变更运行中的服务。")


if __name__ == "__main__":
    try:
        main()
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        RuntimeError,
        subprocess.SubprocessError,
    ) as error:
        raise SystemExit(
            f"未完成出口配置 {type(error).__name__}，请检查地址范围、内部绑定与版本。多网卡时请用 --bind 指定地址。"
        ) from None
