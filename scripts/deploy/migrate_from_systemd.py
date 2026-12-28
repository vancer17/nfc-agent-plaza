"""从 systemd 部署导出门店、监控、B1 与 A2。只写空目标，绝不启停服务或改写源数据库。"""

from __future__ import annotations

import argparse
import hmac
import json
import os
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any
from urllib.parse import urlsplit

import yaml

_ROOT = Path(__file__).resolve().parents[2]
if str(_ROOT) not in sys.path:
    sys.path.insert(0, str(_ROOT))

from scripts.monitor.capture.service import read_private
from scripts.monitor.capture.sources import parse_source
from scripts.monitor.site_config import load_yaml, monitor_identity, parse_site, validate_ports

_CONFIG = Path("/etc/nfc-agent-plaza")
_STATE = Path("/var/lib/nfc-agent-plaza")
# 允许进入 plaza.env 的外部凭据。历史地图键名只在迁移时折叠。
_SECRETS = (
    "ALIBABA_API_KEY", "B1_BAIDU_MAP_AK", "B1_AMAP_WEB_KEY", "B1_TENCENT_MAP_KEY",
    "QWENPAW_DATA_API_TOKEN", "B1_VISION_API_KEY", "B2_LLM_API_KEY",
)
_ALIASES = {
    "AMAP_WEB_SERVICE_KEY": "B1_AMAP_WEB_KEY",
    "AMAP_MAPS_API_KEY": "B1_AMAP_WEB_KEY",
    "TENCENT_MAP_KEY": "B1_TENCENT_MAP_KEY",
}
# 仅展开已存在的旧变量。容器内固定路径随镜像交付，不从旧主机透传。
_FIELDS = {
    "A1_LLM_BASE_URL": "ai.a1.baseUrl",
    "A1_LLM_MODEL": "ai.a1.model",
    "A1_LLM_TIMEOUT_MS": "ai.a1.timeoutMs",
    "A2_EDIT_BASE_URL": "ai.a2Edit.baseUrl",
    "A2_EDIT_MODEL": "ai.a2Edit.model",
    "B1_LLM_MODEL": "ai.b1.model",
    "B1_VISION_BASE_URL": "ai.b1Vision.baseUrl",
    "B1_VISION_MODEL": "ai.b1Vision.model",
    "B2_LLM_BASE_URL": "ai.b2.baseUrl",
    "B2_LLM_MODEL": "ai.b2.model",
    "B2_LLM_TIMEOUT_MS": "ai.b2.timeoutMs",
    "B2_LLM_MAX_STEPS": "ai.b2.maxSteps",
    "B1_HOST_URL": "b1.hostUrl",
    "B1_HOST_SHOP_ID": "b1.hostShopId",
    "B1_HOST_DATASOURCE_ID": "b1.hostDatasourceId",
    "B1_REME_SHOP_ID": "b1.remeShopId",
    "B1_REME_PORT": "b1.remePort",
    "B1_OSM_FALLBACK": "maps.osmFallback",
    "B1_OSM_DEMO_ROUTING": "maps.osmDemoRouting",
    "B1_PHOTON_URL": "maps.photonUrl",
    "B1_OSRM_FOOT_URL": "maps.osrmFootUrl",
    "MONITOR_GATEWAY_HOST": "monitor.gateway.host",
    "MONITOR_GATEWAY_SIGNALING_PORT": "monitor.gateway.signalingPort",
    "MONITOR_GATEWAY_RTSP_PORT": "monitor.gateway.rtspPort",
    "MONITOR_GATEWAY_MEDIA_PORT": "monitor.gateway.mediaPort",
    "MONITOR_WEBRTC_LOOPBACK": "monitor.gateway.webrtcLoopback",
    "MONITOR_VISION_SNAPSHOT_PORT": "monitor.vision.snapshotPort",
    "ANONYMOUS_SESSION_TTL_HOURS": "security.anonymousSessionTtlHours",
    "CUSTOMER_PUBLIC_ORIGIN": "security.customerPublicOrigin",
    "DEMO_MERCHANT_OWNER": "security.demoMerchantOwner",
    "DEMO_CONTENT_OWNER": "security.demoContentOwner",
}


class MigrationError(ValueError):
    """允许向运维显示的迁移错误，只包含问题类型与字段名。"""


def _env(paths: list[Path]) -> dict[str, str]:
    """按数据读取旧 .env.local 与服务环境，保留 JSON 引号，拒绝重复来源的不同值。"""
    merged: dict[str, str] = {}
    conflicts = set()
    for path in paths:
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            item = line.strip().removeprefix("export ").strip()
            if not item or item.startswith("#"):
                continue
            field, sep, raw = item.partition("=")
            name = _ALIASES.get(field.strip(), field.strip())
            if not sep or not re.fullmatch("[A-Za-z_][A-Za-z0-9_]*", name):
                raise MigrationError(f"旧环境文件第 {number} 行格式无效")
            raw = raw.strip()
            if raw.startswith(("'", '"')):
                parts = shlex.split(raw, comments=True)
                if len(parts) != 1:
                    raise MigrationError(f"{name} 引号或行尾无效")
                value = parts[0]
            else:
                value = re.split(r"\s+#", raw, maxsplit=1)[0].strip()
            if not value:
                continue
            if name in merged and merged[name] != value:
                conflicts.add(name)
            merged[name] = value
    if conflicts:
        raise MigrationError("旧配置来源冲突，请先核对 " + "、".join(sorted(conflicts)))
    return merged


def _write(target: Path, content: bytes) -> None:
    """在隔离导出目录独占创建私有文件，不通过宿主机的默认权限暴露机密。"""
    target.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with os.fdopen(os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "wb") as output:
        output.write(content)


def _site(legacy: Path, shop_id: str | None) -> dict[str, Any]:
    """按门店和来源联合核对旧登记，仅支持能无损还原的单店本机中继。"""
    routes = read_private(legacy / "capture/routes.json")
    encoder = read_private(legacy / "encoder.json")
    monitor = read_private(legacy / "data/monitor/config.json")
    relay = read_private(legacy / "relay.json")
    shops = {entry["shopId"] for entry in monitor["sources"]}
    if len(shops) != 1 or (shop_id and shop_id not in shops):
        raise MigrationError("监控清单需恰好对应一个门店，--shop-id 不能筛掉其他门店")
    sources = {entry["id"]: entry for entry in monitor["sources"]}
    files = {path.name.removesuffix(".source.json") for path in (legacy / "capture").glob("*.source.json")}
    if (
        len(sources) != len(monitor["sources"])
        or not (files == routes.keys() == sources.keys() == encoder.keys() == relay["paths"].keys())
        or any("sub" in source for source in sources.values())
    ):
        raise MigrationError("机位重复、缺少来源、包含辅码流或存在未映射机位")
    channels: dict[str, Any] = {}
    for name, route in routes.items():
        source = sources[name]
        channels[name] = {
            "port": route["port"], "mac": route["mac"], "fps": encoder[name]["fps"],
            "label": source["label"], "group": source.get("group", "默认分组"),
            "cameraId": source.get("cameraId", name), "enabled": source.get("enabled", True),
        }
    host, port = relay["rtspAddress"].rsplit(":", 1)
    site: dict[str, Any] = {
        "version": 1, "shopId": shops.pop(),
        "capture": {"channels": channels}, "relay": {"address": host, "port": int(port)},
    }
    lan_path = legacy / "lan/mediamtx.json"
    onvif_path = legacy / "onvif/devices.json"
    if lan_path.is_file():
        outbound = read_private(lan_path)
        host, port = outbound["rtspAddress"].rsplit(":", 1)
        cameras = list(dict.fromkeys(path.split("/", 1)[0] for path in outbound["paths"]))
        (reader,) = outbound["authInternalUsers"]
        if (
            not reader.get("ips") or reader.get("user") != "any" or "pass" in reader
            or set(outbound["paths"]) != {f"{name}/{codec}" for name in cameras for codec in ("h264", "h265")}
            or {rule["path"] for rule in reader["permissions"] if rule["action"] == "read"} != outbound["paths"].keys()
            or any(rule["action"] != "read" for rule in reader["permissions"])
            or any(
                outbound["paths"][f"{name}/h264"]["source"] != sources[name]["main"]
                or outbound["paths"][f"{name}/h265"]["source"] != encoder[name]["input"]
                for name in cameras
            )
        ):
            raise MigrationError("LAN RTSP 权限或路径不符合现有只读出口约束")
        site["lanRtsp"] = {
            "enabled": True, "bind": host, "port": int(port), "cameras": cameras, "readers": reader["ips"],
        }
        if onvif_path.is_file():
            onvif = read_private(onvif_path)
            if onvif["host"] != host or onvif["rtsp_port"] != int(port) or set(onvif["allowed"]) != set(reader["ips"]):
                raise MigrationError("ONVIF 与 LAN RTSP 的地址或读者范围不一致")
            site["onvif"] = {
                "enabled": True,
                "devices": {
                    entry["camera"]: {"port": entry["port"], "name": entry["name"]}
                    for entry in onvif["devices"]
                },
            }
    elif onvif_path.is_file():
        raise MigrationError("ONVIF 缺少 LAN RTSP 配置")
    return site


def _monitor(legacy: Path, config: dict[str, Any], secrets: Path, state: Path) -> None:
    """核对旧机位、编码与标定对应的身份，分别导出厂商授权和可重建运行配置的持久密钥。"""
    site = parse_site(config["site"])
    validate_ports(site, config)
    identity = monitor_identity(site, legacy, None, None)
    encoder = read_private(legacy / "encoder.json")
    sources = set()
    for channel in site.channels:
        name = channel.name
        record = identity["channels"][name]
        address = f"{site.relay_host}:{site.relay_port}"
        if (
            encoder[name]["input"] != f"rtsp://127.0.0.1:{channel.port}/{record['path']}"
            or encoder[name]["output"] != f"rtsp://publish{name}:{record['publish']}@{address}/{name}"
        ):
            raise MigrationError("编码器与原采流路径或中继权限不一致")
        filename = f"{name}.source.json"
        data = read_private(legacy / "capture" / filename)
        source = parse_source(data)
        if source.identity in sources:
            raise MigrationError("同一设备来源重复登记")
        sources.add(source.identity)
        _write(secrets / "monitor/capture" / filename, json.dumps(data).encode())
    _write(secrets / "monitor/state/identity.json", json.dumps(identity).encode())
    for relative in ("capture/routes.json", "encoder.json", "relay.json", "data/monitor/config.json", "onvif/devices.json"):
        if (legacy / relative).is_file():
            _write(state / "runtime" / relative, (legacy / relative).read_bytes())


def _socket(path: str) -> str:
    """仅重映射既有 B1 套接字，拒绝容器中未挂载的路径。"""
    for name in ("upload", "group"):
        target = f"/run/plaza-b1/{name}.sock"
        if path in (target, f"/run/plaza-b1-{name}.sock"):
            return target
    raise MigrationError("B1 快照 socket 未映射")


def _unique(entries: list[tuple[str, Any]]) -> dict[str, Any]:
    """拒绝 JSON 中被后一个同名键遮蔽的数据源。"""
    data = dict(entries)
    if len(data) != len(entries):
        raise MigrationError("B1_HOST_BINDINGS 含重复键")
    return data


def _bindings(env: dict[str, str], legacy_data: Path, b1: dict[str, Any]) -> None:
    """保留单店与所有门店各自的绑定，导出文件严格位于实际复制的数据卷内。"""
    root = legacy_data / "b1"
    files: set[str] = set()
    datasources: set[str] = set()

    def path(value: str, source: str) -> str:
        """将已确认归属的旧文件映射到容器卷，不允许跨范围共用数据源。"""
        original = Path(value)
        if not original.is_absolute() or not original.resolve().is_relative_to(root) or original.resolve() == root:
            raise MigrationError("B1 数据文件不在旧 data/b1 目录内")
        target = "/var/lib/plaza/b1-data/" + str(original.resolve().relative_to(root))
        if target in files or not source or source in datasources:
            raise MigrationError("B1 数据文件或 datasourceId 缺失、重复")
        files.add(target)
        datasources.add(source)
        return target

    if "B1_HOST_DATA_FILE" in env:
        b1["hostDataFile"] = path(env["B1_HOST_DATA_FILE"], env.get("B1_HOST_DATASOURCE_ID", ""))
    if "B1_HOST_SNAPSHOT_SOCKET" in env:
        b1["hostSnapshotSocket"] = _socket(env["B1_HOST_SNAPSHOT_SOCKET"])
    if "B1_HOST_BINDINGS" in env:
        bindings = json.loads(env["B1_HOST_BINDINGS"], object_pairs_hook=_unique)
        if not isinstance(bindings, dict) or bindings.keys() - {"shops", "groups"}:
            raise MigrationError("B1_HOST_BINDINGS 必须是 shops/groups 对象")
        for group in bindings.values():
            for entry in group.values():
                if not isinstance(entry, dict) or entry.keys() - {"dataFile", "datasourceId", "socket"}:
                    raise MigrationError("B1_HOST_BINDINGS 含无效数据源字段")
                entry["dataFile"] = path(entry["dataFile"], entry["datasourceId"])
                if "socket" in entry:
                    entry["socket"] = _socket(entry["socket"])
        b1["hostBindings"] = bindings


def _field(name: str, value: str) -> str | int | bool:
    """按消费字段解析原环境字符串，拒绝把含凭据的 URL 放入可读配置。"""
    if name.endswith(("_PORT", "_TIMEOUT_MS", "_MAX_STEPS", "_TTL_HOURS")):
        if not value.isdecimal():
            raise MigrationError(f"{name} 应为整数")
        return int(value)
    if name in ("B1_OSM_FALLBACK", "B1_OSM_DEMO_ROUTING", "MONITOR_WEBRTC_LOOPBACK"):
        if value.lower() not in ("true", "false", "1", "0", "yes", "no"):
            raise MigrationError(f"{name} 应为布尔值")
        return value.lower() in ("true", "1", "yes")
    if name.endswith(("_URL", "_ORIGIN")):
        endpoint = urlsplit(value)
        if not endpoint.hostname or endpoint.username or endpoint.password or endpoint.query or endpoint.fragment:
            raise MigrationError(f"{name} 不能含认证信息、参数或片段")
    return value


def _config(args: argparse.Namespace, env: dict[str, str], legacy: Path) -> dict[str, Any]:
    """复用交付模板映射已有业务选项，去除模板中的示例绑定与占位端点。"""
    result = load_yaml(_ROOT / "deploy/config/plaza.example.yaml")
    result["monitor"]["site"] = _site(legacy, args.shop_id)
    result["b1"] = {key: val for key, val in result.get("b1", {}).items() if key in ("hostUrl", "remePort")}
    for name, target in _FIELDS.items():
        if name not in env:
            continue
        current = result
        *parents, field = target.split(".")
        for parent in parents:
            current = current.setdefault(parent, {})
        current[field] = _field(name, env[name])
    b1 = result["b1"]
    _bindings(env, legacy / "data", b1)
    if args.ssh_config:
        text = args.ssh_config.read_text(encoding="utf-8")
        if "PRIVATE KEY" in text or not text.strip():
            raise MigrationError("SSH 配置不能包含私钥或为空")
        b1["sshConfig"] = text
    if args.snapshot_config:
        snapshot = load_yaml(args.snapshot_config)
        for listener in snapshot["sockets"].values():
            allowed = {
                "path", "destination", "identity", "knownHosts", "remoteUser", "receiver", "database",
                "scope", "datasourceId", "args",
            }
            if listener.keys() - allowed:
                raise MigrationError("B1 snapshot 含不支持的字段")
            listener["path"] = _socket(listener["path"])
            listener["identity"] = "/run/secrets/b1-tunnel-identity"
            listener["knownHosts"] = "/run/secrets/b1-known-hosts"
        b1["snapshot"] = snapshot
    return result


def backup_sqlite(source: Path, target: Path) -> None:
    """复制稳定的主文件与 WAL 到私有临时区，再通过 SQLite backup 导出，源目录绝不创建或更新 SHM。"""
    wal = source.with_name(source.name + "-wal")
    journal = source.with_name(source.name + "-journal")

    def version(path: Path) -> tuple[int, int, int] | None:
        """比较复制前后的文件身份、大小和高精度写入版本，拒绝热检查点导致的混合副本。"""
        try:
            info = path.stat()
        except FileNotFoundError:
            return None
        if not path.is_file() or path.is_symlink():
            raise MigrationError("SQLite 数据文件或日志类型不安全")
        return info.st_ino, info.st_size, info.st_mtime_ns

    with TemporaryDirectory(dir=target.parent) as temp:
        shadow = Path(temp) / source.name
        for _ in range(5):
            before = (version(source), version(wal), version(journal))
            if before[2] and before[2][1]:
                raise MigrationError("SQLite 回滚日志尚未清理，需等写入完成再迁移")
            try:
                shutil.copyfile(source, shadow)
                if before[1]:
                    shutil.copyfile(wal, shadow.parent / wal.name)
                else:
                    (shadow.parent / wal.name).unlink(missing_ok=True)
            except FileNotFoundError:
                continue
            if before == (version(source), version(wal), version(journal)):
                break
        else:
            raise MigrationError("SQLite 持续写入，请重试或进入维护窗口")
        with closing(sqlite3.connect(shadow)) as replica, closing(sqlite3.connect(target)) as destination:
            replica.backup(destination)
            if destination.execute("PRAGMA quick_check").fetchall() != [("ok",)]:
                raise MigrationError("SQLite 一致性检查未通过")
    target.chmod(0o600)


def _copy_data(source: Path, target: Path, omit: set[Path] | None = None) -> int:
    """导出完整业务目录，数据库使用独立快照，旁路文件与已分卷的私密材料不进入业务卷。"""
    target.mkdir(mode=0o700, parents=True)
    databases = 0
    for item in source.iterdir():
        if omit and item in omit:
            continue
        if item.is_symlink():
            raise MigrationError("业务数据包含未映射的符号链接")
        output = target / item.name
        if item.is_dir():
            databases += _copy_data(item, output, omit)
        elif re.search(r"\.(sqlite3?|db)-(wal|shm|journal)$", item.name, re.I):
            if not item.with_name(item.name.rsplit("-", 1)[0]).is_file():
                raise MigrationError("发现没有主库的 SQLite 日志")
        elif item.suffix.lower() in (".db", ".sqlite", ".sqlite3"):
            backup_sqlite(item, output)
            databases += 1
        elif item.is_file():
            shutil.copyfile(item, output)
            output.chmod(0o600)
        else:
            raise MigrationError("业务数据包含不可迁移的特殊文件")
    return databases


def _verify_shops(state: Path) -> int:
    """在快照上核验门店、已启用规则和原密钥绑定，其他门店与历史账号原样保留。"""
    private = read_private(state / "runtime/data/monitor/config.json")
    sources = {(entry["shopId"], entry["id"]): entry for entry in private["sources"]}
    with closing(sqlite3.connect(state / "shop-data/shops.sqlite")) as database:
        shops = {row[0] for row in database.execute("SELECT id FROM shops")}
        if any(shop not in shops for shop, _ in sources):
            raise MigrationError("监控登记门店不存在于所迁移的 shops.sqlite")
        if database.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitor_analytics'").fetchone():
            for shop, payload, hashes in database.execute("""
                SELECT s.id, a.payload, a.bindings FROM shops s
                JOIN monitor_analytics a ON a.shop=s.id AND a.owner=s.owner
            """):
                bindings = json.loads(hashes)
                for rule in json.loads(payload)["cameras"]:
                    if not rule.get("enabled"):
                        continue
                    source = sources.get((shop, rule["sourceId"]))
                    if (
                        not source or source.get("cameraId", source["id"]) != rule["cameraId"]
                        or rule["quality"] != "main"
                        or bindings.get(rule["cameraId"]) != hmac.digest(
                            private["accessKey"].encode(), source["main"].encode(), "sha256"
                        ).hex()
                    ):
                        raise MigrationError("启用的门店标定与监控来源、画质或密钥不一致")
    return len(shops)


def _stopped() -> None:
    """正式导出前后确认旧服务与 B1 套接字已停，不允许跳过互斥检查。"""
    result = subprocess.run(
        ["systemctl", "list-units", "--state=active,activating,deactivating,reloading",
         "--no-legend", "--plain", "--no-pager", "plaza-live*", "plaza-b1-*"],
        capture_output=True, check=False, timeout=10,
    )
    if result.returncode or result.stdout.strip():
        raise MigrationError("请确认 plaza-live 服务、B1 隧道与套接字均已停止，在线预演使用 --dry-run")


def _export(args: argparse.Namespace, legacy: Path, config: Path, state: Path, env: dict[str, str]) -> None:
    """生成分卷配置和可验证的业务快照，摘要只记录数据数量和需补充的配置名。"""
    data = legacy / "data"
    settings = _config(args, env, legacy)
    secrets = config / "secrets"
    _monitor(legacy, settings["monitor"], secrets, state)
    _write(config / "config/plaza.yaml", (
        "# 从 systemd 导入的站点策略，供应商密钥保存在独立的 secrets/plaza.env。\n"
        + yaml.safe_dump(settings, sort_keys=False, allow_unicode=True)
    ).encode())
    credentials = {name: env[name] for name in _SECRETS if name in env}
    for name, value in credentials.items():
        if not value.isprintable() or any(char.isspace() for char in value) or value.startswith(("'", '"')):
            raise MigrationError(f"{name} 不能直接写入私密 env，请核对格式")
    _write(secrets / "plaza.env", "".join(f"{name}={value}\n" for name, value in credentials.items()).encode())
    if "ALIBABA_API_KEY" not in credentials:
        print("待补充 secrets/plaza.env 的 ALIBABA_API_KEY")
    for source, filename in ((args.identity, "identity"), (args.known_hosts, "known_hosts")):
        if source:
            _write(secrets / "b1" / filename, source.read_bytes())
    if not all((args.identity, args.known_hosts, args.ssh_config, args.snapshot_config)):
        print("未完整提供 B1 SSH 身份、主机指纹、隧道与快照参数，请在启用 b1 前补齐")
    databases = _copy_data(data, state / "shop-data", {data / "b1", data / "monitor/config.json"})
    if (data / "b1").is_dir():
        databases += _copy_data(data / "b1", state / "b1-data")
    for source, target in (
        (args.a2_data, "a2-data"), (args.models, "models/monitor"),
        (args.a2_occ, "a2-occ"), (args.a2_cutout, "a2-cutout"),
    ):
        if not source.is_dir():
            print(f"未发现 {target} 源目录，请在部署前核对")
        elif target == "a2-data":
            databases += _copy_data(source, state / target)
        else:
            shutil.copytree(source, state / target, symlinks=True)
    shops = _verify_shops(state)
    print(f"已核验 {shops} 家门店、{len(settings['monitor']['site']['capture']['channels'])} 个机位、{databases} 个数据库")


def _prepare(args: argparse.Namespace, legacy: Path) -> dict[str, str]:
    """核对旧数据源与环境路径，遇已有连镜或无法确定的配置来源时要求显式恢复。"""
    home = Path.home()
    if not (legacy / "data/shops.sqlite").is_file():
        raise MigrationError("未找到原门店数据库")
    web = _ROOT / ".env.local"
    files = [args.web_env] if args.web_env else ([web] if web.is_file() else [])
    if (legacy / "b1/web.env").is_file():
        files.append(legacy / "b1/web.env")
    env = _env([*files, *args.service_env])
    if (
        any((home / ".config/nfc-agent-plaza").glob("lianjing*.env"))
        or any(name.startswith("A2_LIANJING_") for name in env)
    ):
        raise MigrationError("检测到已有连镜配置，需单独恢复 PostgreSQL、素材、账号与持久加密密钥，禁止自动重建")
    if "PLAZA_CONFIG_FILE" in env:
        raise MigrationError("检测到原有 PLAZA_CONFIG_FILE，请先核对并合并该配置")
    for name, expected in (
        ("SHOP_DATA_DIR", legacy / "data"),
        ("PLAZA_MONITOR_CONFIG", legacy / "data/monitor/config.json"),
    ):
        if name in env and Path(env[name]).expanduser().resolve() != expected:
            raise MigrationError(f"{name} 与 --legacy 指向不同的数据位置")
    for flag, key, default in (
        ("a2_data", "A2_DATA_DIR", _ROOT / ".a2-data"),
        ("a2_occ", "A2_OCC_HOME", home / "openchatcut-a2"),
        ("a2_cutout", "A2_CUTOUT_RUNTIME", home / ".local/share/a2-cutout"),
        ("models", "", _ROOT / ".shop-data/monitor/models"),
    ):
        supplied = getattr(args, flag)
        configured = Path(env[key]).expanduser().resolve() if key in env else None
        if supplied and configured and supplied.resolve() != configured:
            raise MigrationError(f"{key} 与命令行目录不一致")
        resolved = (supplied or configured or default).resolve()
        if (supplied or configured) and not resolved.is_dir():
            raise MigrationError(f"{flag} 源目录不存在")
        setattr(args, flag, resolved)
    return env


def _migrate(args: argparse.Namespace, config: Path, state: Path) -> None:
    """在空目标内先完成隔离导出和校验，通过后才公布各分卷，不合并旧凭据。"""
    legacy = args.legacy.resolve()
    env = _prepare(args, legacy)
    protected = [legacy, args.a2_data, args.models, args.a2_occ, args.a2_cutout]
    if args.dry_run:
        protected.extend([_CONFIG, _STATE])
    if config.is_relative_to(state) or state.is_relative_to(config):
        raise MigrationError("配置目录与状态目录不能重叠")
    for target in (config, state):
        if any(target.is_relative_to(path) or path.is_relative_to(target) for path in protected):
            raise MigrationError("目标不能与源路径或预演保护目录重叠")
        if target.exists() and (not target.is_dir() or any(target.iterdir())):
            raise MigrationError("仅支持空目标目录，禁止覆盖已有配置、密钥或数据")
    if not args.dry_run:
        _stopped()
    for target in (config, state):
        target.mkdir(mode=0o700, parents=True, exist_ok=True)
    with TemporaryDirectory(dir=config) as staging_config, TemporaryDirectory(dir=state) as staging_state:
        _export(args, legacy, Path(staging_config), Path(staging_state), env)
        if not args.dry_run:
            _stopped()
        for staging, target in ((staging_state, state), (staging_config, config)):
            for item in Path(staging).iterdir():
                if (target / item.name).exists() or (target / item.name).is_symlink():
                    raise MigrationError("导出期间目标目录发生变化，拒绝覆盖")
                item.rename(target / item.name)


def main(argv: list[str] | None = None) -> None:
    """在线预演默认自动清理；显式提供两个隔离根目录可留存快照用于演练。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--legacy", type=Path, default=Path.home() / ".local/share/nfc-agent-plaza/monitor-live")
    parser.add_argument("--config-root", type=Path)
    parser.add_argument("--state-root", type=Path)
    parser.add_argument("--shop-id")
    parser.add_argument("--web-env", type=Path)
    parser.add_argument("--service-env", type=Path, action="append", default=[])
    for option in ("identity", "known-hosts", "ssh-config", "snapshot-config", "a2-data", "a2-occ", "a2-cutout", "models"):
        parser.add_argument("--" + option, type=Path)
    parser.add_argument("--dry-run", action="store_true", help="仅导出到隔离目录，不要求停止旧服务")
    args = parser.parse_args(argv)
    if bool(args.config_root) != bool(args.state_root):
        parser.error("--config-root 与 --state-root 必须同时提供")
    previous = os.umask(0o077)
    try:
        if args.dry_run and not args.config_root:
            with TemporaryDirectory() as folder:
                _migrate(args, Path(folder) / "config", Path(folder) / "state")
            print("预演完成，临时快照已清理。正式迁移前仍需排空任务并停止旧服务。")
        else:
            _migrate(args, (args.config_root or _CONFIG).resolve(), (args.state_root or _STATE).resolve())
            print("预演快照已留存，禁止与旧服务同时启动。" if args.dry_run else "正式导出完成，请使用 apply.py --check 校验。")
    finally:
        os.umask(previous)


if __name__ == "__main__":
    try:
        main()
    except MigrationError as error:
        raise SystemExit(f"迁移失败 {error}") from None
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError, sqlite3.Error) as error:
        raise SystemExit(f"迁移失败 {type(error).__name__}，请核对旧配置、目录权限与来源文件。") from None
