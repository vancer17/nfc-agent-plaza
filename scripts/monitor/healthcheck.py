"""容器健康检查：只验证本机进程监听，不把上游摄像机离线误判为服务死亡。"""

from __future__ import annotations

import argparse
import json
import socket
from pathlib import Path
from typing import Any

import yaml

from .ports import MonitorPorts


def _connect(address: str, timeout: float = 2.0) -> None:
    """连接 IPv4 TCP 监听；连接拒绝或超时以非零状态退出。"""
    host, port = address.rsplit(":", 1)
    with socket.create_connection((host, int(port)), timeout=timeout):
        pass


def _json(path: Path) -> dict[str, Any]:
    """读取生成配置并限定为对象，错误响应不输出路径以外内容。"""
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("配置不是对象")
    return data


def main() -> None:
    """按服务类型检查本地端口，不访问外网或相机。"""
    parser = argparse.ArgumentParser(description=__doc__)
    sub = parser.add_subparsers(dest="mode", required=True)
    address = sub.add_parser("address")
    address.add_argument("--value", required=True)
    json_address = sub.add_parser("json-address")
    json_address.add_argument("--file", type=Path, required=True)
    json_address.add_argument("--key", required=True)
    gateway = sub.add_parser("gateway")
    gateway.add_argument("--config", type=Path, required=True)
    vision = sub.add_parser("vision")
    vision.add_argument("--settings", type=Path, required=True)
    onvif = sub.add_parser("onvif")
    onvif.add_argument("--devices", type=Path, required=True)
    args = parser.parse_args()
    if args.mode == "address":
        _connect(args.value)
    elif args.mode == "json-address":
        _connect(str(_json(args.file)[args.key]))
    elif args.mode == "gateway":
        data = yaml.safe_load(args.config.read_text(encoding="utf-8")) or {}
        ports = MonitorPorts.from_monitor(data.get("monitor", {}))
        for port in (ports.signaling, ports.rtsp):
            _connect(f"127.0.0.1:{port}")
    elif args.mode == "vision":
        data = _json(args.settings)
        _connect(f"127.0.0.1:{int(data['snapshotPort'])}")
    elif args.mode == "onvif":
        data = _json(args.devices)
        if not data["devices"]:
            raise ValueError("未配置 ONVIF 设备")
        for entry in data["devices"]:
            _connect(f"{data['host']}:{int(entry['port'])}")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, IndexError, TypeError, json.JSONDecodeError, yaml.YAMLError):
        raise SystemExit(1) from None
