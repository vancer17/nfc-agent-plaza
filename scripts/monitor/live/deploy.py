"""在 Linux 主机生成实时店的本机中继配置和 systemd 单元。不获取账号授权，不修改系统服务。"""

import argparse
import json
import os
import pwd
import re
import secrets
import shutil
import stat
from pathlib import Path

from ..capture.gateway import check_gateway
from ..capture.service import Route, routes
from .encoder import channels

# 部署目录独立于演示及普通开发库。现有网关自动查找同一目录下的 MediaMTX。
BASE = Path.home() / ".local/share/nfc-agent-plaza"
LIVE = BASE / "monitor-live"
ROOT = Path(__file__).resolve().parents[3]


def provision(home: Path, inputs: dict[str, Route], shop: str, fps: int) -> None:
    """仅用于全新门店。按机位生成不同的读写口令，禁止覆盖已标定的地址或重置设备密钥。"""
    if not re.fullmatch("[A-Za-z0-9_-]{1,90}", shop) or not 1 <= fps <= 60:
        raise ValueError("门店或标称帧率无效")
    config = home / "data/monitor/config.json"
    private = [home / "encoder.json", home / "relay.json", config]
    if any(path.exists() or path.is_symlink() for path in private):
        raise FileExistsError("已有私有配置")
    users, sources = [], []
    paths, encoder = {}, {}
    for name, route in inputs.items():
        paths[name] = {"source": "publisher", "overridePublisher": False}
        for action in ("read", "publish"):
            user = action + name
            password = secrets.token_hex(24)
            users.append(
                {
                    "user": user,
                    "pass": password,
                    "ips": ["127.0.0.1"],
                    "permissions": [{"action": action, "path": name}],
                }
            )
            address = f"rtsp://{user}:{password}@127.0.0.1:29554/{name}"
            if action == "read":
                sources.append(
                    {
                        "id": name,
                        "shopId": shop,
                        "label": f"摄像头 {len(sources) + 1:02d}",
                        "main": address,
                    }
                )
            else:
                encoder[name] = {
                    "input": f"rtsp://127.0.0.1:{route.port}/{route.path}",
                    "output": address,
                    "fps": fps,
                }
    relay = {
        "rtspAddress": "127.0.0.1:29554",
        "rtspTransports": ["tcp"],
        "logLevel": "error",
        "rtmp": False,
        "hls": False,
        "webrtc": False,
        "srt": False,
        "moq": False,
        "authInternalUsers": users,
        "paths": paths,
    }
    config.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    store = {"accessKey": secrets.token_hex(24), "sources": sources}
    for path, payload in zip(private, (encoder, relay, store), strict=True):
        with os.fdopen(
            os.open(path, os.O_CREAT | os.O_WRONLY | os.O_EXCL, 0o600), "w"
        ) as target:
            json.dump(payload, target)


def units(root: Path, home: Path, node: Path, names: list[str]) -> dict[str, str]:
    """生成无口令的系统单元。运行身份取自调用用户，依赖只约束启动顺序，停止分析不触及预览。"""
    user = pwd.getpwuid(os.getuid())
    mtx = BASE / "mediamtx-v1.23.0/mediamtx"
    for value in (root, home, node, user.pw_dir, mtx):
        if not re.fullmatch(r"/[a-zA-Z0-9_./+-]+", str(value)):
            raise ValueError("服务路径需要绝对路径，且不能含空格或指令字符")
    python = f"{root}/.venv/bin/python -B -m scripts.monitor"
    data = home / "data"
    services = {
        "capture": (
            f"{python}.capture.service --config {home}/capture --gateway {home}/bin/go2rtc",
            "",
            [home / "capture"],
        ),
        "relay": (f"{mtx} {home}/relay.json", "", []),
        "encoder@": (
            f"{python}.live.encoder --config {home}/encoder.json --channel %i",
            "plaza-live-capture.service plaza-live-relay.service",
            [],
        ),
        "gateway": (
            f"{node} {root}/scripts/monitor/gateway.mjs",
            "plaza-live-relay.service",
            [],
        ),
        "web": (
            f"{node} {root}/node_modules/next/dist/bin/next start --hostname 127.0.0.1 --port 3189",
            "",
            [data, root / ".next/cache"],
        ),
        "vision": (
            f"{python}.vision.service --models {root}/.shop-data/monitor/models",
            "plaza-live-gateway.service",
            [data / "monitor"],
        ),
    }
    files = {}
    wants = []
    for role, (command, after, writable) in services.items():
        hidden = ["监控访问码.txt", "ops"]
        for owner, item in (
            ("capture", "capture"),
            ("encoder@", "encoder.json"),
            ("relay", "relay.json"),
        ):
            if role != owner:
                hidden.append(item)
        if role in ("capture", "relay", "encoder@"):
            hidden.append("data")
        access = [f"ReadWritePaths=-{p}" for p in writable]
        if role == "gateway":
            access.append("Environment=MONITOR_WEBRTC_LOOPBACK=1")
        access.extend(f"InaccessiblePaths=-{home}/{item}" for item in hidden)
        limits = "\n".join(access)
        unit = f"plaza-live-{role}.service"
        if role == "encoder@":
            wants.extend(f"plaza-live-encoder@{name}.service" for name in names)
        else:
            wants.append(unit)
        files[unit] = f"""[Unit]
Description=Agent Plaza live {role}{"%i" if role == "encoder@" else ""}
PartOf=plaza-live.target
After=network.target{(" " + after) if after else ""}
StartLimitIntervalSec=0

[Service]
Type=exec
User={user.pw_uid}
Group={user.pw_gid}
WorkingDirectory={root}
Environment=HOME={user.pw_dir} SHOP_DATA_DIR={data} NEXT_TELEMETRY_DISABLED=1 NODE_ENV=production PYTHONDONTWRITEBYTECODE=1
ExecStart={command}
Restart=always
RestartSec=5s
TimeoutStopSec=12s
UMask=0077
KillMode=control-group
LimitCORE=0
NoNewPrivileges=yes
PrivateTmp=yes
ProtectSystem=strict
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
{limits}
"""
    files["plaza-live.target"] = f"""[Unit]
Description=Agent Plaza live store monitoring
Wants={" ".join(wants)}
After=network.target

[Install]
WantedBy=multi-user.target
"""
    return files


def main() -> None:
    """初始化或重新生成单元。禁止以 root 运行或通过非私有目录装配凭据。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--init-shop", help="为首次部署的门店生成私有配置")
    parser.add_argument("--fps", type=int, help="首次部署时使用的实测标称帧率")
    args = parser.parse_args()
    os.umask(0o077)
    info = LIVE.lstat()
    if (
        os.getuid() == 0
        or not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise PermissionError("部署需非 root 私有目录")
    node = shutil.which("node")
    if not node or (args.init_shop is None) != (args.fps is None):
        raise ValueError("需要 Node 和正确的初始化参数")
    inputs = routes(LIVE / "capture")
    check_gateway(LIVE / "bin/go2rtc")
    if args.init_shop:
        provision(LIVE, inputs, args.init_shop, args.fps)
    encoders = channels(LIVE / "encoder.json")
    if {c.name: c.source for c in encoders} != {
        n: f"rtsp://127.0.0.1:{r.port}/{r.path}" for n, r in inputs.items()
    }:
        raise ValueError("采流与转码端点不一致")
    directory = LIVE / "units"
    directory.mkdir(exist_ok=True)
    for name, content in units(ROOT, LIVE, Path(node).resolve(), list(inputs)).items():
        (directory / name).write_text(content)
    print(f"已在私有部署目录生成 {len(inputs)} 个机位的服务单元。未修改系统服务。")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, RuntimeError, KeyError, TypeError) as error:
        raise SystemExit(
            f"生成失败 {type(error).__name__}，请核对私有目录、设备清单和依赖。"
        ) from None
