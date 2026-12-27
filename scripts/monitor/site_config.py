"""从统一的监控站点配置生成各媒体服务所需私有配置，不修改运行中的服务。"""

from __future__ import annotations

import argparse
import fcntl
import json
import os
import re
import secrets
import subprocess
from collections.abc import Iterator
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass, field
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path
from tempfile import NamedTemporaryFile, TemporaryDirectory
from typing import Any
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import yaml

from .capture.network import normalize_mac, private_ip, verify_network
from .capture.service import read_private
from .capture.sources import parse_source
from .live import lan
from .ports import MonitorPorts, port as _port

_NAME = re.compile(r"[A-Za-z0-9_-]{1,64}")
_SHOP = re.compile(r"[A-Za-z0-9_-]{1,90}")
_PATH = re.compile(r"[0-9a-f]{64}")
_SECRET = re.compile(r"[0-9a-f]{48}")
_DEVICE = re.compile(r"cam[0-9a-f]{16}")
_BROKER = re.compile(r"rtsp://127\.0\.0\.1:18563/[0-9a-f]{32}")


@dataclass(frozen=True, slots=True)
class Channel:
    """一个采流转码通道的非敏感拓扑参数。"""

    name: str
    port: int
    path: str | None = field(repr=False)  # 仅旧版独立站点文件含路径，统一配置从私有状态恢复。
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


def _mapping(value: object, name: str, fields: tuple[str, ...] | None = None) -> dict[str, Any]:
    """要求配置节点为映射，拒绝未知键，避免误拼读者范围后回退到整个局域网。"""
    if not isinstance(value, dict):
        raise ValueError(f"{name} 必须是对象")
    if fields and value.keys() - set(fields):
        raise ValueError(f"{name} 包含不支持的字段")
    return value


def _string(value: object, name: str) -> str:
    """校验非空字符串，并去除人工编辑产生的首尾空白。"""
    if not isinstance(value, str) or not value.strip():
        raise ValueError(f"{name} 必须是非空字符串")
    return value.strip()


def _display(value: object, name: str, maximum: int) -> str:
    """交给工作台展示的名称不能包含取流地址或控制字符。"""
    text = _string(value, name)
    if len(text) > maximum or not text.isprintable() or re.search("rtsps?://", text, re.I):
        raise ValueError(f"{name} 不符合监控展示名称要求")
    return text


class _UniqueLoader(yaml.SafeLoader):
    """防止重复的机位或配置节点被 YAML 解析器静默覆盖。"""

    def construct_mapping(self, node: yaml.MappingNode, deep: bool = False) -> dict[str, Any]:
        """在映射构造时核对实际的键数，错误只输出行号。"""
        result = super().construct_mapping(node, deep)
        if len(result) != len(node.value):
            raise ValueError(f"配置第 {node.start_mark.line + 1} 行有重复键")
        return result


def load_yaml(path: Path) -> dict[str, Any]:
    """只解析不可执行的配置对象，避免原始 YAML 错误将字段值写进日志。"""
    try:
        return _mapping(yaml.load(path.read_text(encoding="utf-8"), Loader=_UniqueLoader), "配置")
    except yaml.YAMLError:
        raise ValueError("YAML 格式无效") from None


def read_site(path: Path) -> Site:
    """读取统一部署文件，兼容尚未迁移的旧独立站点。"""
    data = load_yaml(path)
    if "monitor" in data:
        return parse_site(_mapping(data["monitor"], "monitor").get("site"))
    return parse_site(data, legacy=True)


def parse_site(raw: object, *, legacy: bool = False) -> Site:
    """校验单店拓扑，私有流名只能从旧部署迁移，禁止写入统一 YAML。"""
    data = _mapping(raw, "monitor.site", ("version", "shopId", "capture", "relay", "lanRtsp", "onvif"))
    if type(data.get("version")) is not int or data["version"] != 1:
        raise ValueError("站点配置版本必须为 1")
    shop_id = _string(data.get("shopId"), "shopId")
    if not _SHOP.fullmatch(shop_id):
        raise ValueError("shopId 格式无效")
    capture = _mapping(data.get("capture"), "capture", ("channels",))
    raw_channels = _mapping(capture.get("channels"), "capture.channels")
    if len(raw_channels) > 9:
        raise ValueError("最多允许 9 个小米通道")
    channels: list[Channel] = []
    for raw_name, raw_spec in raw_channels.items():
        name = _string(raw_name, "通道名")
        if not _NAME.fullmatch(name) or name != raw_name:
            raise ValueError("通道名格式无效")
        spec = _mapping(raw_spec, f"capture.channels.{name}", (
            "path", "port", "mac", "fps", "label", "group", "cameraId", "enabled",
        ))
        if not legacy and "path" in spec:
            raise ValueError("monitor.site 禁止声明私有采流 path")
        channel_path = _string(spec.get("path"), f"{name}.path") if legacy else None
        if channel_path and not _PATH.fullmatch(channel_path):
            raise ValueError(f"{name}.path 必须是 64 位小写十六进制")
        fps = spec.get("fps")
        if type(fps) is not int or not 1 <= fps <= 60:
            raise ValueError(f"{name}.fps 必须为 1 至 60")
        camera_id = _string(spec.get("cameraId", name), f"{name}.cameraId")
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
                label=_display(spec.get("label", name), f"{name}.label", 32),
                group=_display(spec.get("group", "默认分组"), f"{name}.group", 24),
                camera_id=camera_id,
                enabled=enabled,
            )
        )
    if len({item.port for item in channels}) != len(channels):
        raise ValueError("采流端口不能重复")
    if legacy and len({item.path for item in channels}) != len(channels):
        raise ValueError("采流路径不能重复")
    if len({item.camera_id for item in channels}) != len(channels):
        raise ValueError("统计机位 cameraId 不能重复")
    if len({item.mac for item in channels}) != len(channels):
        raise ValueError("物理设备不能重复登记")
    relay = _mapping(data.get("relay"), "relay", ("address", "port"))
    relay_host = _string(relay.get("address", "127.0.0.1"), "relay.address")
    if relay_host != "127.0.0.1":
        raise ValueError("本机媒体中继只允许 127.0.0.1")
    relay_port = _port(relay.get("port"), "relay.port")
    lan_raw = _mapping(data.get("lanRtsp", {}), "lanRtsp", ("enabled", "cameras", "readers", "port", "bind"))
    lan_enabled = lan_raw.get("enabled", False)
    if type(lan_enabled) is not bool:
        raise ValueError("lanRtsp.enabled 必须是布尔值")
    lan_cameras = lan_raw.get("cameras", [])
    if not isinstance(lan_cameras, list) or any(
        not isinstance(item, str) or item not in {channel.name for channel in channels}
        for item in lan_cameras
    ):
        raise ValueError("lanRtsp.cameras 必须引用已登记通道")
    if len(set(lan_cameras)) != len(lan_cameras):
        raise ValueError("lanRtsp.cameras 不能重复")
    readers_raw = lan_raw.get("readers", [])
    if not isinstance(readers_raw, list) or any(not isinstance(item, str) for item in readers_raw):
        raise ValueError("lanRtsp.readers 必须是 CIDR 列表")
    for reader in readers_raw:
        IPv4Network(reader, strict=False)
    lan_port = _port(lan_raw.get("port", lan.PORT), "lanRtsp.port")
    lan_bind = _string(lan_raw.get("bind"), "lanRtsp.bind") if lan_enabled else None
    if lan_bind and not private_ip(IPv4Address(lan_bind)):
        raise ValueError("lanRtsp.bind 必须是门店私网地址")
    if lan_enabled and not lan_cameras:
        raise ValueError("启用局域网 RTSP 时必须选择机位")
    onvif_raw = _mapping(data.get("onvif", {}), "onvif", ("enabled", "host", "devices"))
    onvif_enabled = onvif_raw.get("enabled", False)
    if type(onvif_enabled) is not bool:
        raise ValueError("onvif.enabled 必须是布尔值")
    if onvif_enabled and not lan_enabled:
        raise ValueError("ONVIF 复用局域网 RTSP，必须同时启用 lanRtsp")
    onvif_host = lan_bind if onvif_enabled else None
    if onvif_enabled and onvif_raw.get("host", lan_bind) != lan_bind:
        raise ValueError("onvif.host 必须与 lanRtsp.bind 一致")
    onvif_devices_raw = _mapping(onvif_raw.get("devices", {}), "onvif.devices")
    onvif_devices: dict[str, dict[str, Any]] = {}
    for camera, raw_device in onvif_devices_raw.items():
        if camera not in {channel.name for channel in channels}:
            raise ValueError("onvif.devices 必须引用已登记通道")
        device = _mapping(raw_device, f"onvif.devices.{camera}", ("port", "name"))
        onvif_devices[str(camera)] = {
            "port": _port(device.get("port"), f"onvif.devices.{camera}.port"),
            "name": _string(device.get("name"), f"onvif.devices.{camera}.name"),
        }
    if onvif_enabled and set(onvif_devices) != set(lan_cameras):
        raise ValueError("ONVIF 设备必须与局域网 RTSP 机位一致")
    if onvif_enabled and set(onvif_devices) != {"door", "area"}:
        raise ValueError("当前 ONVIF 服务只支持 door 和 area 两个独立机位")
    if len({device["port"] for device in onvif_devices.values()}) != len(onvif_devices):
        raise ValueError("ONVIF 设备端口不能重复")
    if onvif_enabled and any(device["port"] == lan_port for device in onvif_devices.values()):
        raise ValueError("ONVIF 与 LAN RTSP 端口冲突")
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


def _write(path: Path, payload: object, limit: int = 65536) -> None:
    """原子替换变更的私有材料，验证前拒绝覆盖符号链接或其他用户的文件。"""
    raw = (json.dumps(payload, ensure_ascii=False, indent=2) + "\n").encode()
    if len(raw) > limit:
        raise ValueError("配置过大")
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.exists() or path.is_symlink():
        if read_private(path, limit) == payload:
            return
    with NamedTemporaryFile(dir=path.parent, delete=False) as target:
        temporary = Path(target.name)
        try:
            target.write(raw)
            target.flush()
            os.fsync(target.fileno())
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)


@contextmanager
def monitor_lock(directory: Path) -> Iterator[None]:
    """渲染器和设备管理器共用目录锁，避免原子替换配置后锁住旧文件。"""
    directory.mkdir(mode=0o700, parents=True, exist_ok=True)
    descriptor = os.open(directory, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(descriptor, fcntl.LOCK_EX)
        yield
    finally:
        os.close(descriptor)


def _managed_device(source: dict) -> bool:
    """旧站点可自定义 cam 开头的机位名，只有同时指向专用回环路径才是管理器投影。"""
    return bool(
        _DEVICE.fullmatch(source["id"])
        and isinstance(source.get("main"), str) and _BROKER.fullmatch(source["main"])
    )


def merge_devices(base: dict, projection: dict, shop_id: str) -> dict:
    """替换同店的标准机位投影。禁止将摄像头地址或凭据直接交给工作台和预览网关。"""
    _mapping(projection, "标准机位投影", ("shopId", "sources"))
    if (
        not _SHOP.fullmatch(shop_id) or projection.get("shopId") != shop_id
        or not isinstance(projection.get("sources"), list)
        or not isinstance(base.get("sources"), list)
    ):
        raise ValueError("标准机位投影与站点不匹配")
    sources = []
    for item in base["sources"]:
        if (
            not isinstance(item, dict) or item.get("shopId") != shop_id
            or not isinstance(item.get("id"), str) or not _NAME.fullmatch(item["id"])
        ):
            raise ValueError("已有机位与站点不匹配")
        if not _managed_device(item):
            sources.append(item)
    if len(sources) + len(projection["sources"]) > 64:
        raise ValueError("每店最多允许 64 个机位")
    paths: set[str] = set()
    for item in projection["sources"]:
        _mapping(item, "标准机位", ("shopId", "id", "cameraId", "label", "main", "sub", "enabled"))
        if (
            item.get("shopId") != shop_id
            or not isinstance(item.get("id"), str) or not _DEVICE.fullmatch(item["id"])
            or item.get("cameraId") != item["id"] or type(item.get("enabled")) is not bool
        ):
            raise ValueError("标准机位身份无效")
        for quality in (("main", "sub") if "sub" in item else ("main",)):
            url = item.get(quality)
            if not isinstance(url, str) or not _BROKER.fullmatch(url) or url in paths:
                raise ValueError("标准机位必须使用独立的本机中继地址")
            paths.add(url)
        label = _display(item.get("label"), "标准机位名称", 32)
        if len(label.encode("utf-16-le")) > 64:
            raise ValueError("标准机位名称过长")
        sources.append({**item, "label": label})
    if (
        len({item["id"] for item in sources}) != len(sources)
        or len({item.get("cameraId", item["id"]) for item in sources}) != len(sources)
    ):
        raise ValueError("机位或统计标识重复")
    return {**base, "sources": sources}


def _existing(path: Path, *, allow_empty: bool = False) -> dict[str, Any]:
    """缺文件表示尚未初始化，除允许空路数的采流表外，空对象或权限异常必须显式恢复。"""
    if not path.exists() and not path.is_symlink():
        return {}
    data = read_private(path)
    if not data and not allow_empty:
        raise ValueError(f"已有 {path.name} 为空")
    return data


def _runtime_identity(runtime: Path, shop_id: str) -> dict[str, Any]:
    """从已有运行文件提取影响标定的最小材料，拒绝口令、路径和机位不完整的旧部署。"""
    route_file = runtime / "capture/routes.json"
    routes = _existing(route_file, allow_empty=True)
    relay = _existing(runtime / "relay.json")
    monitor = _existing(runtime / "data/monitor/config.json")
    onvif = _existing(runtime / "onvif/devices.json")
    if not any((monitor, route_file.exists(), relay, onvif)):
        return {}
    if not (monitor and route_file.exists() and relay):
        raise ValueError("监控运行材料不完整，请先恢复设备密钥与机位配置")
    users = {item["user"]: item for item in relay["authInternalUsers"]}
    uuids = {item["camera"]: item["uuid"] for item in onvif.get("devices", [])}
    # 标准机位的身份由管理器保存，不参与小米采流路径与中继权限的恢复。
    sources = {item["id"]: item for item in monitor["sources"] if not _managed_device(item)}
    shops = {item["shopId"] for item in monitor["sources"]} or {shop_id}
    if (
        len(shops) != 1
        or len({item["id"] for item in monitor["sources"]}) != len(monitor["sources"])
        or set(sources) != set(routes)
        or len(users) != len(routes) * 2
        or len(users) != len(relay["authInternalUsers"])
        or len(uuids) != len(onvif.get("devices", []))
        or not uuids.keys() <= sources.keys()
    ):
        raise ValueError("监控运行材料的门店、机位或内部权限不一致")
    channels = {}
    for name, route in routes.items():
        source = sources[name]
        for action in ("read", "publish"):
            user = users.get(action + name)
            if (
                not user or user.get("ips") != ["127.0.0.1"]
                or user.get("permissions") != [{"action": action, "path": name}]
            ):
                raise ValueError("已有中继账号权限无法无损迁移")
        password = users["read" + name]["pass"]
        if source.get("sub") or source["main"] != f"rtsp://read{name}:{password}@{relay['rtspAddress']}/{name}":
            raise ValueError("已有视频源无法无损映射至内部中继")
        channels[name] = {
            "mac": normalize_mac(route["mac"]),
            "cameraId": source.get("cameraId", name),
            "path": route["path"],
            "read": password,
            "publish": users["publish" + name]["pass"],
        }
        if name in uuids:
            channels[name]["uuid"] = uuids[name]
    return {"shopId": shops.pop(), "accessKey": monitor["accessKey"], "channels": channels}


def monitor_identity(
    site: Site, runtime: Path, private_state: Path | None, access_key_file: Path | None
) -> dict[str, Any]:
    """持久密钥优先；首次升级导入完整旧状态，仅全新站点或新机位生成随机身份。"""
    saved = _existing(private_state / "identity.json") if private_state else {}
    if not saved:
        saved = _runtime_identity(runtime, site.shop_id)
    key_file = access_key_file or runtime / "access.key"
    key = key_file.read_text(encoding="utf-8").strip() if key_file.is_file() else None
    if saved:
        if saved["shopId"] != site.shop_id:
            raise ValueError("监控持久身份所属门店与 monitor.site.shopId 不一致")
        if key is not None and key != saved["accessKey"]:
            raise ValueError("已有设备密钥来源冲突")
        key = saved["accessKey"]
        entries = _mapping(saved["channels"], "已有机位身份")
    else:
        entries = {}
        if key is None:
            key = secrets.token_hex(24)
    if not isinstance(key, str) or not _SECRET.fullmatch(key):
        raise ValueError("监控设备密钥格式无效")
    for channel in site.channels:
        if channel.name not in entries:
            entries[channel.name] = {
                "mac": channel.mac,
                "cameraId": channel.camera_id,
                "path": channel.path or secrets.token_hex(32),
                "read": secrets.token_hex(24),
                "publish": secrets.token_hex(24),
            }
        record = entries[channel.name]
        if (
            record["mac"] != channel.mac
            or record["cameraId"] != channel.camera_id
            or (channel.path and record["path"] != channel.path)
        ):
            raise ValueError("机位与持久设备身份不一致，禁止复用旧标定")
        if site.onvif_enabled and channel.name in site.onvif_devices and "uuid" not in record:
            record["uuid"] = str(uuid4())
    paths, uuids = set(), set()
    for record in entries.values():
        path = record["path"]
        if not _PATH.fullmatch(path) or path in paths:
            raise ValueError("持久采流路径无效或重复")
        paths.add(path)
        if any(not _SECRET.fullmatch(record[action]) for action in ("read", "publish")):
            raise ValueError("中继内部口令格式无效")
        if "uuid" in record:
            uuid = record["uuid"]
            if not isinstance(uuid, str) or str(UUID(uuid)) != uuid or uuid in uuids:
                raise ValueError("ONVIF 设备身份无效或重复")
            uuids.add(uuid)
    return {"shopId": site.shop_id, "accessKey": key, "channels": entries}


def validate_ports(site: Site, monitor: dict[str, Any]) -> MonitorPorts:
    """校验共用主机网络的内部端口，避免同一端口交给多个进程。"""
    ports = MonitorPorts.from_monitor(monitor)
    used = [ports.signaling, ports.rtsp, ports.media, ports.snapshot, site.relay_port]
    used.extend(item.port for item in site.channels)
    if len(set(used)) != len(used):
        raise ValueError("monitor.gateway、vision、采流或中继端口冲突")
    return ports


def render(
    site_path: Path | None,
    runtime_home: Path,
    *,
    runtime_config: Path | None = None,
    private_state: Path | None = None,
    access_key_file: Path | None = None,
    source_dir: Path | None = None,
    check_only: bool = False,
) -> dict[str, object]:
    """按同一规则装配监控配置。预检额外核验已登记设备的直连和 MAC，不发布任何文件。"""
    data = load_yaml(runtime_config) if runtime_config else {}
    monitor = _mapping(data.get("monitor", {}), "monitor")
    if site_path is not None:
        if "site" in monitor:
            raise ValueError("--site 与 monitor.site 不能重复配置")
        site = parse_site(load_yaml(site_path), legacy=True)
    else:
        site = parse_site(monitor.get("site"))
    ports = validate_ports(site, monitor)
    if check_only and site.channels and source_dir is None:
        raise ValueError("设备预检需要 --source-dir")
    endpoints: dict[str, str] = {}
    if source_dir is not None:
        identities = set()
        for channel in site.channels:
            source = parse_source(read_private(source_dir / f"{channel.name}.source.json"))
            if source.identity in identities:
                raise ValueError("采流来源重复")
            identities.add(source.identity)
            if check_only:
                endpoints[channel.name] = urlsplit(source.url).hostname or ""
    identity = monitor_identity(site, runtime_home, private_state, access_key_file)
    routes: dict[str, dict[str, object]] = {}
    encoder: dict[str, dict[str, object]] = {}
    relay_paths: dict[str, dict[str, object]] = {}
    users: list[dict[str, object]] = []
    sources: list[dict[str, object]] = []
    for channel in site.channels:
        record = identity["channels"][channel.name]
        routes[channel.name] = {"port": channel.port, "path": record["path"], "mac": channel.mac}
        credentials: dict[str, str] = {}
        for action in ("read", "publish"):
            username = action + channel.name
            password = record[action]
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
            "input": f"rtsp://127.0.0.1:{channel.port}/{record['path']}",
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
    payloads: dict[str, object] = {
        "capture/routes.json": routes,
        "encoder.json": encoder,
        "relay.json": relay,
        "vision.json": {"snapshotPort": ports.snapshot, "rtspPort": ports.rtsp},
    }
    if site.lan_enabled:
        # 在临时目录检查真实网卡和出口 ACL，失败时保留上一版所有运行文件。
        with TemporaryDirectory() as folder:
            staging = Path(folder)
            for name in ("capture/routes.json", "encoder.json", "relay.json"):
                _write(staging / name, payloads[name])
            outbound = lan.configuration(
                staging,
                list(site.lan_cameras),
                site.lan_bind,
                list(site.lan_readers) or None,
                site.lan_port,
            )
        payloads["lan/mediamtx.json"] = outbound
        if site.onvif_enabled:
            (reader,) = outbound["authInternalUsers"]
            devices = [
                {"camera": camera, **device, "uuid": identity["channels"][camera]["uuid"]}
                for camera, device in site.onvif_devices.items()
            ]
            payloads["onvif/devices.json"] = {
                "devices": devices, "host": site.onvif_host,
                "rtsp_port": site.lan_port, "allowed": reader["ips"],
            }
    if check_only:
        failures = []
        for channel in site.channels:
            try:
                verify_network(endpoints[channel.name], channel.mac)
            except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
                reason = str(error)
                if reason not in ("routed_network", "tunnel_route", "invalid_route", "neighbor_unconfirmed"):
                    reason = "无法确认路由或邻居 MAC"
                failures.append(f"{channel.name} {reason}")
        if failures:
            raise ValueError("设备直连预检失败 " + "，".join(failures))
    directory = runtime_home / "data/monitor"
    # 预检不创建运行目录。正常渲染必须在锁内重新读取投影，避免覆盖刚保存的机位。
    if not check_only:
        runtime_home.mkdir(mode=0o700, parents=True, exist_ok=True)
    with nullcontext() if check_only and not directory.exists() else monitor_lock(directory):
        projection = _existing(directory / "devices.json") or {"shopId": site.shop_id, "sources": []}
        payloads["data/monitor/config.json"] = merge_devices(
            {"accessKey": identity["accessKey"], "sources": sources}, projection, site.shop_id
        )
        if check_only:
            return {"checked": len(site.channels), "files": []}
        if private_state:
            _write(private_state / "identity.json", identity)
        for name, payload in payloads.items():
            _write(runtime_home / name, payload)
        if private_state:
            for optional in ("lan/mediamtx.json", "onvif/devices.json"):
                if optional not in payloads:
                    (runtime_home / optional).unlink(missing_ok=True)
    return {
        "shopId": site.shop_id,
        "channels": [channel.name for channel in site.channels],
        "files": ["runtime/" + name for name in payloads],
    }


def main() -> None:
    """命令入口：在私有运行目录生成配置，并只输出不含访问材料的摘要。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--site", type=Path, help="仅供旧独立站点在迁移前使用")
    parser.add_argument("--private-state", type=Path)
    parser.add_argument("--runtime", type=Path, required=True)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--access-key-file", type=Path)
    parser.add_argument("--source-dir", type=Path)
    parser.add_argument("--check-only", action="store_true", help="仅预检配置和登记设备直连，不写入私有状态或运行目录")
    args = parser.parse_args()
    if not args.site and not args.config:
        parser.error("需要 --config 指定统一配置")
    os.umask(0o077)
    summary = render(
        args.site,
        args.runtime,
        runtime_config=args.config,
        private_state=args.private_state,
        access_key_file=args.access_key_file,
        source_dir=args.source_dir,
        check_only=args.check_only,
    )
    print(json.dumps(summary, ensure_ascii=False))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, AttributeError, subprocess.SubprocessError) as error:
        detail = str(error) if type(error) is ValueError else type(error).__name__
        raise SystemExit(f"配置生成失败 {detail}") from None
