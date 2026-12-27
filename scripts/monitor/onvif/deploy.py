"""根据已有免密 RTSP 出口生成两路 ONVIF 公共身份与只读范围，不安装或停启服务。"""

import json
import os
import re
import stat
from ipaddress import IPv4Network
from pathlib import Path
from uuid import uuid4

from ..capture.service import read_private
from ..live import lan
from .model import Device

# 两个机位使用独立的设备端口，复用局域网 RTSP 只读出口。
CAMERAS = {"door": ("Agent Plaza Door", 18081), "area": ("Agent Plaza Area", 18082)}
UNIT = "plaza-live-onvif.service"


def unit(config: Path) -> str:
    """以独立身份运行，由 systemd 投递设备配置，与已部署的 RTSP 出口联动。"""
    if not re.fullmatch(r"/[a-zA-Z0-9_./+-]+", str(config)):
        raise ValueError("配置路径无效")
    return f"""[Unit]
Description=Agent Plaza ONVIF virtual cameras
After=network.target {lan.UNIT}
PartOf={lan.UNIT}
StartLimitIntervalSec=0

[Service]
Type=exec
DynamicUser=yes
WorkingDirectory=/usr/local/lib/nfc-agent-plaza
LoadCredential=devices.json:{config}
ExecStart=/usr/bin/python3 -B -s -m onvif.service --config %d/devices.json
Restart=always
RestartSec=5s
TimeoutStopSec=10s
UMask=0077
LimitCORE=0
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelModules=yes
ProtectKernelTunables=yes
ProtectControlGroups=yes
NoNewPrivileges=yes
RestrictAddressFamilies=AF_INET AF_UNIX AF_NETLINK
CapabilityBoundingSet=
MemoryMax=160M
TasksMax=32

[Install]
WantedBy={lan.UNIT}
"""


def prepare(home: Path) -> None:
    """保留机位 UUID，只复制已验证的 LAN 读权限，拒绝把隐藏的上游地址带到设备服务。"""
    dest = home / "onvif"
    for path in (home, home / "lan", dest):
        if path == dest:
            path.mkdir(mode=0o700, exist_ok=True)
        info = path.lstat()
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
        ):
            raise PermissionError("非私有部署目录")
    outbound = read_private(home / "lan/mediamtx.json")
    (reader,) = outbound["authInternalUsers"]
    host, port = outbound["rtspAddress"].split(":")
    if not isinstance(reader["ips"], list) or not reader["ips"]:
        raise ValueError("缺少局域网读者范围")
    listen, allow = lan.network(host, reader["ips"], int(port))
    paths = {f"{key}/{codec}" for key in CAMERAS for codec in ("h264", "h265")}
    if (
        listen != outbound["rtspAddress"]
        or reader["user"] != "any"
        or "pass" in reader
        or outbound["authMethod"] != "internal"
        or outbound["rtspTransports"] != ["tcp"]
        or paths != set(outbound["paths"])
        or any(p["action"] != "read" for p in reader["permissions"])
        or paths != {p["path"] for p in reader["permissions"]}
    ):
        raise ValueError("出口权限或路径与设备不匹配")
    file = dest / "devices.json"
    previous = {}
    if file.exists():
        entries = read_private(file)["devices"]
        previous = {d["camera"]: d["uuid"] for d in entries}
        if (
            len(entries) != len(CAMERAS)
            or previous.keys() != CAMERAS.keys()
            or len(set(previous.values())) != len(CAMERAS)
        ):
            raise ValueError("设备身份缺失或重复")
    devices = []
    details = [
        "ONVIF 虚拟摄像头 · RTSP/TCP · 免密只读",
        "",
    ]
    for camera, (name, http_port) in CAMERAS.items():
        entry = {
            "camera": camera,
            "port": http_port,
            "name": name,
            "uuid": previous[camera] if previous else str(uuid4()),
        }
        device = Device(
            **entry,
            host=host,
            allowed=tuple(IPv4Network(net) for net in allow),
            rtsp_port=int(port),
        )
        devices.append(entry)
        details.extend(
            [name, device.xaddr, device.stream("h264"), device.stream("h265"), ""]
        )
    data = {
        "devices": devices,
        "host": host,
        "rtsp_port": int(port),
        "allowed": allow,
    }
    service = unit(file)
    lan.save(file, json.dumps(data))
    lan.save(dest / "ONVIF接入.txt", "\n".join(details))
    lan.save(dest / UNIT, service)


if __name__ == "__main__":
    try:
        os.umask(0o077)
        if os.getuid() == 0:
            raise PermissionError("请以部署用户运行")
        prepare(lan.LIVE)
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        raise SystemExit(
            f"生成失败 {type(error).__name__}，请检查 LAN 出口、权限及已有设备身份。"
        ) from None
    print("已生成 ONVIF 单元、设备配置与免密接入说明。")
