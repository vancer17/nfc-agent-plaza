"""从统一的监控站点配置生成各媒体服务所需私有配置，不修改运行中的服务。"""

from __future__ import annotations

import argparse
import json
import os
import re
import secrets
from dataclasses import dataclass
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
from typing import Any
from uuid import UUID, uuid4

import yaml

from .capture.network import normalize_mac
from .capture.service import read_private
from .live import lan

_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}")
_SHOP = re.compile(r"[A-Za-z0-9_-]{1,90}")
_PATH = re.compile(r"[0-9a-f]{64}")
_SECRET = re.compile(r"[0-9a-f]{48}")


@dataclass(frozen=True, slots=True)
class Channel:
    """一个采流转码通道的非敏感拓扑参数。"""

    name: str
    port: int
    path: str
    mac: str
    fps: int
    label: str
    group: str
    camera_id: str
    enabled: bool


@dataclass(frozen=True, slots=True)
class Site:
    """经过校验的站点配置；派生地址和密钥不在这里重复声明。"""

    shop_id: str
    channels: tuple[Channel, ...]
    relay_host: str
    relay_port: int
    lan_enabled: bool
    lan_bind: str | None
    lan_port: int
    lan_cameras: tuple[str, ...]
    lan_readers: tuple[str, ...]
    onvif_enabled: bool
    onvif_host: str | None
    onvif_devices: dict[str, dict[str, Any]]


def _mapping(value: object, name: str) -> dict[str, Any]:
    """要求配置节点为映射，避免错误类型在更深层产生模糊报错。"""
    if not isinstance(value, dict):
        raise ValueError(f"{name} 必须是对象")
    return value


def _port(value: object, name: str) -> int:
    """校验用户服务端口范围，拒绝布尔值和越界端口。"""
    if type(value) is not int or not 1024 <= value <= 65535:
        raise ValueError(f"{name} 必须是 1024 至 65535 的整数")
    return value


def _string(value: object, name: str) -> str:
    """校验非空字符串，并去除人工编辑产生的首尾空白。"""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} 必须是非空字符串")
    return value.strip()


def read_site(path: Path) -> Site:
    """读取并校验站点 YAML，所有可派生端点和凭据均不在输入中保存。"""
    raw = yaml.safe_load(path.read_text(encoding="utf-8"))
    data = _mapping(raw, "站点配置")
    if data.get("version") != 1:
        raise ValueError("站点配置版本必须为 1")
    shop_id = _string(data.get("shopId"), "shopId")
    if not _SHOP.fullmatch(shop_id):
        raise ValueError("shopId 格式无效")
    capture = _mapping(data.get("capture"), "capture")
    raw_channels = _mapping(capture.get("channels"), "capture.channels")
    if not 1 <= len(raw_channels) <= 9:
        raise ValueError("监控通道数必须为 1 至 9")
    channels: list[Channel] = []
    for raw_name, raw_spec in raw_channels.items():
        name = _string(raw_name, "通道名")
        if not _NAME.fullmatch(name):
            raise ValueError("通道名格式无效")
        spec = _mapping(raw_spec, f"capture.channels.{name}")
        channel_path = _string(spec.get("path"), f"{name}.path")
        if not _PATH.fullmatch(channel_path):
            raise ValueError(f"{name}.path 必须是 64 位小写十六进制")
        fps = spec.get("fps")
        if type(fps) is not int or not 1 <= fps <= 60:
            raise ValueError(f"{name}.fps 必须为 1 至 60")
        camera_id = _string(spec.get("cameraId") or name, f"{name}.cameraId")
        if not _NAME.fullmatch(camera_id):
            raise ValueError(f"{name}.cameraId 格式无效")
        enabled = spec.get("enabled", True)
        if type(enabled) is not bool:
            raise ValueError(f"{name}.enabled 必须是布尔值")
        channels.append(
            Channel(
                name=name,
                port=_port(spec.get("port"), f"{name}.port"),
                path=channel_path,
                mac=normalize_mac(spec.get("mac")),
                fps=fps,
                label=_string(spec.get("label") or name, f"{name}.label"),
                group=_string(spec.get("group") or "默认分组", f"{name}.group"),
                camera_id=camera_id,
                enabled=enabled,
            )
        )
    if len({item.port for item in channels}) != len(channels):
        raise ValueError("采流端口不能重复")
    if len({item.path for item in channels}) != len(channels):
        raise ValueError("采流路径不能重复")
    if len({item.mac for item in channels}) != len(channels):
        raise ValueError("物理设备不能重复登记")
    relay = _mapping(data.get("relay"), "relay")
    relay_host = _string(relay.get("address") or "127.0.0.1", "relay.address")
    if relay_host != "127.0.0.1":
        raise ValueError("本机媒体中继只允许 127.0.0.1")
    relay_port = _port(relay.get("port"), "relay.port")
    lan_raw = _mapping(data.get("lanRtsp") or {"enabled": False}, "lanRtsp")
    lan_enabled = lan_raw.get("enabled", False)
    if type(lan_enabled) is not bool:
        raise ValueError("lanRtsp.enabled 必须是布尔值")
    lan_cameras = lan_raw.get("cameras") or []
    if not isinstance(lan_cameras, list) or any(
        not isinstance(item, str) or item not in {channel.name for channel in channels}
        for item in lan_cameras
    ):
        raise ValueError("lanRtsp.cameras 必须引用已登记通道")
    if len(set(lan_cameras)) != len(lan_cameras):
        raise ValueError("lanRtsp.cameras 不能重复")
    readers_raw = lan_raw.get("readers") or []
    if not isinstance(readers_raw, list) or any(not isinstance(item, str) for item in readers_raw):
        raise ValueError("lanRtsp.readers 必须是 CIDR 列表")
    for reader in readers_raw:
        IPv4Network(reader, strict=False)
    lan_port = _port(lan_raw.get("port") or 8554, "lanRtsp.port")
    lan_bind = _string(lan_raw.get("bind"), "lanRtsp.bind") if lan_enabled else None
    if lan_enabled and not lan_cameras:
        raise ValueError("启用局域网 RTSP 时必须选择机位")
    onvif_raw = _mapping(data.get("onvif") or {"enabled": False}, "onvif")
    onvif_enabled = onvif_raw.get("enabled", False)
    if type(onvif_enabled) is not bool:
        raise ValueError("onvif.enabled 必须是布尔值")
    if onvif_enabled and not lan_enabled:
        raise ValueError("ONVIF 复用局域网 RTSP，必须同时启用 lanRtsp")
    onvif_host = _string(onvif_raw.get("host"), "onvif.host") if onvif_enabled else None
    if onvif_enabled:
        IPv4Address(onvif_host)
        if onvif_host != lan_bind:
            raise ValueError("onvif.host 必须与 lanRtsp.bind 一致")
    onvif_devices_raw = _mapping(onvif_raw.get("devices") or {}, "onvif.devices")
    onvif_devices: dict[str, dict[str, Any]] = {}
    for camera, raw_device in onvif_devices_raw.items():
        if camera not in {channel.name for channel in channels}:
            raise ValueError("onvif.devices 必须引用已登记通道")
        device = _mapping(raw_device, f"onvif.devices.{camera}")
        onvif_devices[str(camera)] = {
            "port": _port(device.get("port"), f"onvif.devices.{camera}.port"),
            "name": _string(device.get("name"), f"onvif.devices.{camera}.name"),
        }
    if onvif_enabled and set(onvif_devices) != set(lan_cameras):
        raise ValueError("ONVIF 设备必须与局域网 RTSP 机位一致")
    if len({device["port"] for device in onvif_devices.values()}) != len(onvif_devices):
        raise ValueError("ONVIF 设备端口不能重复")
    return Site(
        shop_id=shop_id,
        channels=tuple(channels),
        relay_host=relay_host,
        relay_port=relay_port,
        lan_enabled=lan_enabled,
        lan_bind=lan_bind,
        lan_port=lan_port,
        lan_cameras=tuple(lan_cameras),
        lan_readers=tuple(readers_raw),
        onvif_enabled=onvif_enabled,
        onvif_host=onvif_host,
        onvif_devices=onvif_devices,
    )


def _existing(path: Path) -> dict[str, Any]:
    """读取已有生成配置以复用口令和身份；损坏时拒绝静默重置。"""
    if not path.exists():
        return {}
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError("已有运行配置不是对象")
    return data


def _write(path: Path, payload: object) -> None:
    """在私有目录内原子写入生成配置，避免服务读到半截 JSON。"""
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    content = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    if path.exists() and path.read_text(encoding="utf-8") == content:
        os.chmod(path, 0o600)
        return
    temporary = path.with_name(path.name + ".next")
    with os.fdopen(os.open(temporary, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600), "w", encoding="utf-8") as target:
        target.write(content)
        target.flush()
        os.fsync(target.fileno())
    os.replace(temporary, path)


def _secret(existing: object) -> str:
    """复用有效内部口令，缺失时生成 48 位十六进制随机值。"""
    return existing if isinstance(existing, str) and _SECRET.fullmatch(existing) else secrets.token_hex(24)


def _access_key(path: Path, existing: object) -> str:
    """优先读取独立访问码文件，其次复用运行配置，最后为新部署生成。"""
    if path.is_file():
        value = path.read_text(encoding="utf-8").strip()
        if not _SECRET.fullmatch(value):
            raise ValueError("监控访问码文件必须是 48 位十六进制")
        return value
    return _secret(existing)


def _runtime_ports(path: Path | None) -> dict[str, object]:
    """从共享运行配置读取 Python 服务端口，缺省时保持现有回环端口。"""
    data: dict[str, Any] = {}
    if path and path.exists():
        parsed = yaml.safe_load(path.read_text(encoding="utf-8"))
        if parsed is not None:
            data = _mapping(parsed, "运行配置")
    monitor = _mapping(data.get("monitor") or {}, "monitor")
    vision = _mapping(monitor.get("vision") or {}, "monitor.vision")
    return {"snapshotPort": _port(vision.get("snapshotPort") or 18555, "monitor.vision.snapshotPort")}


def render(
    site_path: Path,
    runtime_home: Path,
    *,
    runtime_config: Path | None = None,
    access_key_file: Path | None = None,
    source_dir: Path | None = None,
) -> dict[str, object]:
    """生成编码、中继、网关、LAN RTSP、ONVIF 和视觉服务配置，并返回摘要。"""
    site = read_site(site_path)
    if source_dir is not None:
        for channel in site.channels:
            source = source_dir / f"{channel.name}.source.json"
            read_private(source)
    runtime_home.mkdir(mode=0o700, parents=True, exist_ok=True)
    for folder in (
        runtime_home,
        runtime_home / "capture",
        runtime_home / "data",
        runtime_home / "data/monitor",
        runtime_home / "lan",
        runtime_home / "onvif",
    ):
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        os.chmod(folder, 0o700)
    old_relay = _existing(runtime_home / "relay.json")
    old_monitor = _existing(runtime_home / "data/monitor/config.json")
    old_onvif = _existing(runtime_home / "onvif/devices.json")
    old_users = {
        item["user"]: item
        for item in old_relay.get("authInternalUsers", [])
        if isinstance(item, dict) and isinstance(item.get("user"), str)
    }
    access_path = access_key_file or runtime_home / "access.key"
    access_key = _access_key(access_path, old_monitor.get("accessKey"))
    routes: dict[str, dict[str, object]] = {}
    encoder: dict[str, dict[str, object]] = {}
    relay_paths: dict[str, dict[str, object]] = {}
    users: list[dict[str, object]] = []
    sources: list[dict[str, object]] = []
    for channel in site.channels:
        routes[channel.name] = {"port": channel.port, "path": channel.path, "mac": channel.mac}
        credentials: dict[str, str] = {}
        for action in ("read", "publish"):
            username = action + channel.name
            password = _secret(old_users.get(username, {}).get("pass"))
            credentials[action] = f"rtsp://{username}:{password}@{site.relay_host}:{site.relay_port}/{channel.name}"
            users.append(
                {
                    "user": username,
                    "pass": password,
                    "ips": ["127.0.0.1"],
                    "permissions": [{"action": action, "path": channel.name}],
                }
            )
        relay_paths[channel.name] = {"source": "publisher", "overridePublisher": False}
        encoder[channel.name] = {
            "input": f"rtsp://127.0.0.1:{channel.port}/{channel.path}",
            "output": credentials["publish"],
            "fps": channel.fps,
        }
        sources.append(
            {
                "id": channel.name,
                "shopId": site.shop_id,
                "label": channel.label,
                "main": credentials["read"],
                "cameraId": channel.camera_id,
                "enabled": channel.enabled,
                "group": channel.group,
            }
        )
    relay = {
        "rtspAddress": f"{site.relay_host}:{site.relay_port}",
        "rtspTransports": ["tcp"],
        "logLevel": "error",
        "rtmp": False,
        "hls": False,
        "webrtc": False,
        "srt": False,
        "moq": False,
        "authInternalUsers": users,
        "paths": relay_paths,
    }
    delivered = ["runtime/capture/routes.json", "runtime/encoder.json", "runtime/relay.json", "runtime/data/monitor/config.json"]
    _write(runtime_home / "capture/routes.json", routes)
    _write(runtime_home / "encoder.json", encoder)
    _write(runtime_home / "relay.json", relay)
    _write(runtime_home / "data/monitor/config.json", {"accessKey": access_key, "sources": sources})
    _write(runtime_home / "vision.json", _runtime_ports(runtime_config))
    if site.lan_enabled:
        outbound = lan.configuration(
            runtime_home,
            list(site.lan_cameras),
            site.lan_bind,
            list(site.lan_readers) or None,
            site.lan_port,
        )
        _write(runtime_home / "lan/mediamtx.json", outbound)
        delivered.append("runtime/lan/mediamtx.json")
    if site.onvif_enabled:
        outbound = _existing(runtime_home / "lan/mediamtx.json")
        (reader,) = outbound["authInternalUsers"]
        host = site.onvif_host
        rtsp_port = site.lan_port
        previous = {
            entry["camera"]: entry.get("uuid")
            for entry in old_onvif.get("devices", [])
            if isinstance(entry, dict) and isinstance(entry.get("camera"), str)
        }
        def preserved_uuid(camera: str) -> str:
            """复用已登记的合法 UUID；缺失时为新机位生成稳定身份。"""
            previous_value = previous.get(camera)
            return str(UUID(previous_value)) if isinstance(previous_value, str) else str(uuid4())

        devices = [
            {
                "camera": camera,
                "port": device["port"],
                "name": device["name"],
                "uuid": preserved_uuid(camera),
            }
            for camera, device in site.onvif_devices.items()
        ]
        _write(
            runtime_home / "onvif/devices.json",
            {"devices": devices, "host": host, "rtsp_port": rtsp_port, "allowed": reader["ips"]},
        )
        delivered.append("runtime/onvif/devices.json")
    return {
        "shopId": site.shop_id,
        "channels": [channel.name for channel in site.channels],
        "files": delivered,
    }


def main() -> None:
    """命令入口：在私有运行目录生成配置，并只输出不含访问材料的摘要。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site", type=Path, required=True)
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--access-key-file", type=Path)
    parser.add_argument("--source-dir", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    summary = render(
        args.site,
        args.runtime,
        runtime_config=args.config,
        access_key_file=args.access_key_file,
        source_dir=args.source_dir,
    )
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError, yaml.YAMLError) as error:
        raise SystemExit(f"配置生成失败 {type(error).__name__}: {error}") from None
