"""把现有 systemd monitor-live 数据与配置转换为 Compose 主机目录，不启动或停止服务。"""

from __future__ import annotations

import argparse
import json
import os
import shlex
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

import yaml

_ROOT = Path(__file__).resolve().parents[2]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from scripts.monitor.site_config import read_site


def _json(path: Path) -> dict[str, Any]:
    """读取源运行文件并限定为 JSON 对象。"""
    data = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise ValueError(f"{path.name} 不是对象")
    return data


def _env(path: Path) -> dict[str, str]:
    """读取 env 文件，空白值保留为未配置。"""
    result: dict[str, str] = {}
    if not path.is_file():
        return result
    for line in path.read_text(encoding="utf-8").splitlines():
        item = line.strip()
        if not item or item.startswith("#") or "=" not in item:
            continue
        name, raw = item.split("=", 1)
        parsed = shlex.split(raw, comments=True)
        result[name.strip()] = parsed[0] if parsed else ""
    return result


def _private_copy(source: Path, target: Path) -> None:
    """复制密钥或运行文件并收紧到部署用户私有权限。"""
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    shutil.copy2(source, target)
    os.chmod(target, 0o600)


def _site(legacy: Path, shop_id: str | None) -> dict[str, Any]:
    """从旧生成配置恢复权威站点 YAML，保留机位、端口、MAC 和展示身份。"""
    routes = _json(legacy / "capture/routes.json")
    encoder = _json(legacy / "encoder.json")
    monitor = _json(legacy / "data/monitor/config.json")
    relay = _json(legacy / "relay.json")
    sources = {entry["id"]: entry for entry in monitor.get("sources", [])}
    selected_shop = shop_id or next((entry.get("shopId") for entry in sources.values()), "")
    if not selected_shop:
        raise ValueError("无法确定门店 ID")
    channels: dict[str, Any] = {}
    for name, route in routes.items():
        source = sources.get(name, {})
        spec = encoder[name]
        channels[name] = {
            "port": route["port"],
            "path": route["path"],
            "mac": route["mac"],
            "fps": spec["fps"],
            "label": source.get("label", name),
            "group": source.get("group", "默认分组"),
            "cameraId": source.get("cameraId", name),
            "enabled": source.get("enabled", True),
        }
    relay_address = str(relay.get("rtspAddress") or "127.0.0.1:29554")
    relay_host, relay_port = relay_address.rsplit(":", 1)
    site: dict[str, Any] = {
        "version": 1,
        "shopId": selected_shop,
        "capture": {"channels": channels},
        "relay": {"address": relay_host, "port": int(relay_port)},
    }
    lan_path = legacy / "lan/mediamtx.json"
    if lan_path.is_file():
        outbound = _json(lan_path)
        host, port = str(outbound["rtspAddress"]).rsplit(":", 1)
        cameras = []
        for item in outbound.get("paths", {}):
            camera = str(item).split("/", 1)[0]
            if camera not in cameras:
                cameras.append(camera)
        (reader,) = outbound.get("authInternalUsers", [{}])
        site["lanRtsp"] = {
            "enabled": True,
            "bind": host,
            "port": int(port),
            "cameras": cameras,
            "readers": reader.get("ips", []),
        }
        onvif_path = legacy / "onvif/devices.json"
        if onvif_path.is_file():
            onvif = _json(onvif_path)
            site["onvif"] = {
                "enabled": True,
                "host": onvif["host"],
                "devices": {
                    entry["camera"]: {"port": entry["port"], "name": entry["name"]}
                    for entry in onvif.get("devices", [])
                },
            }
    return site


def _rewrite_bindings(value: str, legacy_data: Path) -> str:
    """把旧宿主 b1 数据路径改为容器固定挂载路径，并更新 Unix 套接字位置。"""
    try:
        parsed = json.loads(value)
    except json.JSONDecodeError:
        return value

    def visit(item: Any) -> Any:
        if isinstance(item, dict):
            result = {}
            for key, child in item.items():
                if key == "dataFile" and isinstance(child, str):
                    prefix = str(legacy_data / "b1") + "/"
                    result[key] = "/var/lib/plaza/b1-data/" + child.removeprefix(prefix)
                elif key == "socket" and isinstance(child, str):
                    result[key] = child.replace("/run/plaza-b1-upload.sock", "/run/plaza-b1/upload.sock").replace(
                        "/run/plaza-b1-group.sock", "/run/plaza-b1/group.sock"
                    )
                else:
                    result[key] = visit(child)
            return result
        if isinstance(item, list):
            return [visit(child) for child in item]
        return item

    return json.dumps(visit(parsed), ensure_ascii=False, separators=(",", ":"))


def main() -> None:
    """在源服务停止后复制数据库、模型和密钥，并生成新的站点与 Web 环境文件。"""
    root = _ROOT
    home = Path.home()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy", type=Path, default=home / ".local/share/nfc-agent-plaza/monitor-live")
    parser.add_argument("--config-root", type=Path, default=Path("/etc/nfc-agent-plaza"))
    parser.add_argument("--state-root", type=Path, default=Path("/var/lib/nfc-agent-plaza"))
    parser.add_argument("--shop-id")
    parser.add_argument("--identity", type=Path)
    parser.add_argument("--known-hosts", type=Path)
    parser.add_argument("--ssh-config", type=Path)
    parser.add_argument("--snapshot-config", type=Path)
    parser.add_argument("--a2-data", type=Path, default=root / ".a2-data")
    parser.add_argument("--a2-occ", type=Path, default=home / "openchatcut-a2")
    parser.add_argument("--a2-cutout", type=Path, default=home / ".local/share/a2-cutout")
    parser.add_argument("--force-live", action="store_true", help="允许在源服务运行时复制，可能得到不一致数据库")
    args = parser.parse_args()
    body = subprocess.run(
        ["systemctl", "is-active", "plaza-live-web.service"],
        text=True,
        capture_output=True,
        check=False,
    ).stdout.strip()
    if body == "active" and not args.force_live:
        raise SystemExit("请先停止 plaza-live.target 与 plaza-b1-tunnel.service，再执行迁移。")
    legacy = args.legacy.resolve()
    legacy_data = legacy / "data"
    config_root = args.config_root
    state_root = args.state_root
    secrets_root = config_root / "secrets"
    for folder in (
        config_root / "config",
        config_root / "monitor",
        config_root / "b1",
        secrets_root / "monitor/capture",
        secrets_root / "b1",
        state_root / "runtime/capture",
        state_root / "runtime/data/monitor",
        state_root / "runtime/onvif",
        state_root / "runtime/lan",
        state_root / "b1-run",
    ):
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
    if not (legacy_data / "shops.sqlite").is_file():
        raise SystemExit("未找到现有门店数据库")
    shutil.copytree(legacy_data, state_root / "shop-data", dirs_exist_ok=True)
    b1_data = legacy_data / "b1"
    if b1_data.is_dir():
        shutil.copytree(b1_data, state_root / "b1-data", dirs_exist_ok=True)
    models = root / ".shop-data/monitor/models"
    if models.is_dir():
        shutil.copytree(models, state_root / "models/monitor", dirs_exist_ok=True)
    for source, target in (
        (args.a2_data, state_root / "a2-data"),
        (args.a2_occ, state_root / "a2-occ"),
        (args.a2_cutout, state_root / "a2-cutout"),
    ):
        if source and source.is_dir():
            shutil.copytree(source, target, dirs_exist_ok=True)
    for source in sorted((legacy / "capture").glob("*.source.json")):
        _private_copy(source, secrets_root / "monitor/capture" / source.name)
    for relative, target in (
        ("encoder.json", state_root / "runtime/encoder.json"),
        ("relay.json", state_root / "runtime/relay.json"),
        ("capture/routes.json", state_root / "runtime/capture/routes.json"),
        ("data/monitor/config.json", state_root / "runtime/data/monitor/config.json"),
        ("onvif/devices.json", state_root / "runtime/onvif/devices.json"),
    ):
        source = legacy / relative
        if source.is_file():
            _private_copy(source, target)
    site = _site(legacy, args.shop_id)
    site_path = config_root / "monitor/site.yaml"
    site_path.write_text(
        "# 由现有 monitor-live 配置迁移；部署前核对局域网 IP、口令来源和 ONVIF 身份。\n"
        + yaml.safe_dump(site, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    os.chmod(site_path, 0o600)
    read_site(site_path)
    merged = _env(root / ".env.local")
    merged.update(_env(legacy / "b1/web.env"))
    old_data_prefix = str(legacy_data / "b1") + "/"
    if merged.get("B1_HOST_DATA_FILE", "").startswith(old_data_prefix):
        merged["B1_HOST_DATA_FILE"] = "/var/lib/plaza/b1-data/" + merged["B1_HOST_DATA_FILE"].removeprefix(old_data_prefix)
    if merged.get("B1_HOST_BINDINGS"):
        merged["B1_HOST_BINDINGS"] = _rewrite_bindings(merged["B1_HOST_BINDINGS"], legacy_data)
    socket = merged.get("B1_HOST_SNAPSHOT_SOCKET", "")
    merged["B1_HOST_SNAPSHOT_SOCKET"] = socket.replace("/run/plaza-b1-upload.sock", "/run/plaza-b1/upload.sock").replace(
        "/run/plaza-b1-group.sock", "/run/plaza-b1/group.sock"
    )
    web_env = secrets_root / "web.env"
    web_env.write_text("".join(f"{name}={shlex.quote(value)}\n" for name, value in sorted(merged.items())), encoding="utf-8")
    os.chmod(web_env, 0o600)
    for source, target in (
        (args.identity, secrets_root / "b1/identity"),
        (args.known_hosts, secrets_root / "b1/known_hosts"),
        (args.ssh_config, config_root / "b1/ssh_config"),
        (args.snapshot_config, config_root / "b1/snapshot.yaml"),
    ):
        if source:
            _private_copy(source, target)
    print("迁移数据与配置已生成。请核对 site.yaml、web.env、B1 身份文件和模型后执行 scripts/deploy/apply.py。")


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, json.JSONDecodeError) as error:
        raise SystemExit(f"迁移失败 {type(error).__name__}: {error}") from None
