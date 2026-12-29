"""Compose 运行验收。检查所选服务、声明的健康探针与已标定机位的连续供帧，不读取真实画面。"""

from __future__ import annotations

import argparse
import hmac
import http.client
import json
import re
import sqlite3
import subprocess
import time
from contextlib import closing
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

_ROOT = Path(__file__).resolve().parents[2]
# 系统必备的长期服务，防止生产清单误删某一服务后反被判为全部通过。
CORE = {
    "web", "monitor-device-manager", "monitor-capture", "monitor-relay", "monitor-encoder", "monitor-gateway",
    "monitor-vision", "lianjing-dns", "lianjing-db", "lianjing",
}


class VerificationError(ValueError):
    """只携带无敏感值的验收错误，便于终端安全展示。"""


def _compose(command: list[str], options: list[str]) -> str:
    """只在内存解析 Compose 结果，失败不把展开的容器命令、环境或凭据写入日志。"""
    result = subprocess.run(command + options, cwd=_ROOT, capture_output=True, text=True, timeout=20)
    if result.returncode:
        raise VerificationError(f"Compose {options[0]} 读取失败，请核对清单、profile 与 Docker Engine")
    return result.stdout


def _states(body: str) -> dict[str, list[dict[str, Any]]]:
    """兼容 Compose v2 返回的 JSON 数组和逐行 JSON，保留同服务的全部实例。"""
    rows = json.loads(body) if body.lstrip().startswith("[") else [
        json.loads(line) for line in body.splitlines() if line.strip()
    ]
    result: dict[str, list[dict[str, Any]]] = {}
    for row in rows:
        result.setdefault(row["Service"], []).append(row)
    return result


def _failures(
    selected: set[str], services: dict[str, Any], states: dict[str, list[dict[str, Any]]]
) -> list[str]:
    """已声明探针的长期服务必须 healthy，单例服务不能缺失、重复或处于 starting。"""
    problems = []
    for name in sorted(selected):
        if name not in services:
            problems.append(f"{name} 不在启用的编排清单")
            continue
        rows = states.get(name, [])
        if len(rows) != 1:
            problems.append(f"{name} 容器缺失或重复")
            continue
        row = rows[0]
        status, health = row.get("State"), row.get("Health")
        check = services[name].get("healthcheck") or {}
        required = bool(check) and not check.get("disable") and check.get("test") != ["NONE"]
        if services[name].get("restart") == "no":
            if status != "exited" or row.get("ExitCode") != 0:
                problems.append(f"{name} 未成功完成")
        elif status != "running":
            problems.append(f"{name} 未运行")
        elif (required or health) and health != "healthy":
            problems.append(f"{name} 健康检查未通过")
    return problems


def _mount(service: dict[str, Any], target: str) -> Path:
    """直接从已展开的 Compose 绑定卷取得真实主机目录，避免使用错误实例的监控密钥。"""
    (source,) = [
        entry["source"] for entry in service["volumes"]
        if entry["type"] == "bind" and entry["target"] == target
    ]
    return Path(source)


def _rules(root: Path, shop: str) -> dict[str, tuple[str, str, int]]:
    """仅检查已开通且属于当前门店所有人的分析规则，未标定时明确报告无法验证供帧。"""
    file = root / "shops.sqlite"
    if not file.is_file():
        return {}
    with closing(sqlite3.connect(file.as_uri() + "?mode=ro", uri=True, timeout=1)) as database:
        if not database.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitor_analytics'").fetchone():
            return {}
        record = database.execute("""
            SELECT a.payload FROM monitor_analytics a JOIN shops s ON a.shop=s.id AND a.owner=s.owner
            WHERE s.id=?
        """, (shop,)).fetchone()
    cameras = json.loads(record[0])["cameras"] if record else []
    return {
        entry["cameraId"]: (entry["sourceId"], entry["quality"], entry["revision"])
        for entry in cameras if entry.get("enabled") is True
    }


def _frames(port: int, path: str, token: str) -> dict[str, dict[str, Any]]:
    """只调用本机视觉结果端口，禁止代理和重定向，不打印请求头、查询参数或识别内容。"""
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=3)) as client:
        client.request("GET", path, headers={"Authorization": "Bearer " + token})
        with client.getresponse() as response:
            if response.status != 200:
                raise VerificationError(f"monitor-vision 快照请求失败，HTTP {response.status}")
            items = json.loads(response.read(1024 * 1024))["items"]
    return {entry["cameraId"]: entry for entry in items}


def _vision(service: dict[str, Any], deadline: float) -> str:
    """核验相同规则、同一取流代次的快照序号递增和帧龄，确认统计库可读且不制造客流。"""
    directory = _mount(service, "/var/lib/plaza/runtime/data/monitor")
    settings = _mount(service, "/var/lib/plaza/runtime/vision.json")
    root = _mount(service, "/var/lib/plaza/shop-data")
    file = directory / "config.json"
    if file.is_symlink() or not file.is_file() or file.stat().st_mode & 0o077:
        raise VerificationError("monitor-vision 私有配置权限不安全")
    monitor = json.loads(file.read_bytes())
    if monitor["sources"] == []:
        return "本店尚未接入机位，未验证视频和客流"
    (shop,) = {entry["shopId"] for entry in monitor["sources"]}
    active = {
        entry["id"] for entry in monitor["sources"] if entry.get("enabled", True)
    }
    rules = {camera: rule for camera, rule in _rules(root, shop).items() if rule[0] in active}
    if not rules:
        return "未启用分析规则，供帧与客流写入尚未验证"
    key = monitor["accessKey"]
    port = json.loads(settings.read_bytes())["snapshotPort"]
    if not re.fullmatch("[0-9a-f]{48}", key) or type(port) is not int or not 1024 <= port <= 65535:
        raise VerificationError("monitor-vision 设备密钥或快照端口无效")
    token = hmac.digest(key.encode(), b"monitor/analytics/snapshot", "sha256").hex()
    path = "/snapshot?" + urlencode({"shopId": shop, "cameraIds": ",".join(rules)})
    previous: dict[str, tuple[str, int]] = {}
    while True:
        try:
            rows = _frames(port, path, token)
        except (VerificationError, OSError, http.client.HTTPException):
            # 视觉进程会先监听端口再读取首批规则，初始快照尚未加载时短暂拒绝访问。
            if time.monotonic() >= deadline:
                raise
            previous.clear()
            time.sleep(0.6)
            continue
        current: dict[str, tuple[str, int]] = {}
        advanced = 0
        for camera, expected in rules.items():
            item = rows.get(camera, {})
            age, epoch, seq = item.get("ageMs"), item.get("streamEpoch"), item.get("seq")
            if (
                item.get("status") != "ok" or type(age) is not int or not 0 <= age < 750
                or not isinstance(epoch, str) or not epoch or type(seq) is not int or seq < 1
                or (item.get("sourceId"), item.get("quality"), item.get("revision")) != expected
            ):
                continue
            current[camera] = (epoch, seq)
            if camera in previous and previous[camera][0] == epoch and previous[camera][1] < seq:
                advanced += 1
        if advanced == len(rules):
            break
        if time.monotonic() >= deadline:
            raise VerificationError(f"monitor-vision 供帧未通过，{advanced}/{len(rules)} 路最近快照新鲜且序号递增")
        previous = current
        time.sleep(0.6)
    traffic = root / "monitor/traffic.sqlite"
    try:
        with closing(sqlite3.connect(traffic.as_uri() + "?mode=ro", uri=True, timeout=1)) as db:
            db.execute("SELECT 1 FROM traffic_buckets LIMIT 1").fetchone()
            if db.execute("PRAGMA journal_mode").fetchone() != ("wal",):
                raise VerificationError("监控统计库未启用 WAL")
    except sqlite3.Error:
        raise VerificationError("无法读取监控统计库") from None
    return f"{advanced} 路门店分析快照持续更新，WAL 统计库可读，实际客流增量需现场核验"


def main(argv: list[str] | None = None) -> None:
    """按同一部署清单或显式服务集合验收，支持重复 profile 和有限启动等待。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=_ROOT / "deploy/.env")
    parser.add_argument("--dev", action="store_true")
    parser.add_argument("--profile", action="append", default=[])
    parser.add_argument("--timeout", type=int, default=0, help="等待服务和供帧就绪的最长秒数")
    parser.add_argument("services", nargs="*")
    args = parser.parse_args(argv)
    if not 0 <= args.timeout <= 3600:
        parser.error("--timeout 必须为 0 至 3600 秒")
    command = ["docker", "compose", "--env-file", str(args.env_file.resolve()), "-f", str(_ROOT / "deploy/compose.yaml")]
    if args.dev:
        command.extend(["-f", str(_ROOT / "deploy/compose.dev.yaml")])
    if not args.profile and not args.dev:
        # 独立验收与发布入口共享同一选型，防止现场漏验 LAN、回环或经营诊断执行服务。
        if __package__:
            from .apply import _env_file, _profiles, load_yaml
        else:
            from apply import _env_file, _profiles, load_yaml

        values = _env_file(args.env_file.resolve())
        config = Path(values.get("PLAZA_CONFIG_ROOT", "/etc/nfc-agent-plaza"))
        args.profile = _profiles(load_yaml(config / "config/plaza.yaml"), [], config / "config/b1.yaml")
    for profile in args.profile:
        command.extend(["--profile", profile])
    services = json.loads(_compose(command, ["config", "--format", "json"]))["services"]
    # 发布入口负责核验 run --rm 一次性任务，显式指定服务时才检查已保留的任务容器。
    selected = set(args.services) if args.services else CORE | {
        name for name, spec in services.items() if spec.get("restart") != "no"
    }
    if not args.services and "b1" in args.profile:
        selected.add("b1-worker")
    if any(not re.fullmatch(r"[a-z0-9][a-z0-9_-]*", name) for name in selected):
        raise VerificationError("服务名称无效")
    deadline = time.monotonic() + args.timeout
    while True:
        states = _states(_compose(command, ["ps", "--all", "--format", "json"]))
        failures = _failures(selected, services, states)
        if not failures:
            break
        if time.monotonic() >= deadline:
            raise VerificationError("，".join(failures))
        time.sleep(1)
    print("已通过进程与健康检查 " + "、".join(sorted(selected)))
    if "monitor-vision" in selected:
        print(_vision(services["monitor-vision"], max(deadline, time.monotonic() + 1.5)))


if __name__ == "__main__":
    try:
        main()
    except VerificationError as error:
        raise SystemExit(f"验收失败 {error}") from None
    except (OSError, ValueError, TypeError, KeyError, AttributeError, subprocess.SubprocessError,
            sqlite3.Error, http.client.HTTPException) as error:
        raise SystemExit(f"验收失败 {type(error).__name__}，请核对 Compose 状态、运行挂载与视觉服务") from None
