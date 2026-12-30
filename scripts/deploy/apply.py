"""门店发布入口。预检统一配置、分阶段启动预构建容器，验收后才保存有效发布摘要。"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import platform
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[2]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts.monitor.site_config import load_yaml, parse_site


def _env_file(path: Path) -> dict[str, str]:
    """读取纯部署参数。禁止隐式 shell 展开和父进程覆盖，否则宿主核验与实际挂载会分叉。"""
    values: dict[str, str] = {}
    allowed = {"PLAZA_REGISTRY", "PLAZA_IMAGE_TAG", "PLAZA_WEB_IMAGE_TAG", "PLAZA_CONFIG_ROOT", "PLAZA_STATE_ROOT",
               "PLAZA_SECRETS_ROOT", "PLAZA_UID", "PLAZA_GID", "PLAZA_TZ", "PLAZA_CUSTOMER_LAN"}
    for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
        if not line.strip() or line.lstrip().startswith("#"):
            continue
        name, _, raw = line.partition("=")
        fields = shlex.split(raw, comments=True)
        if name not in allowed or name in values or len(fields) != 1 or not re.fullmatch(r"[a-zA-Z0-9_./:+-]+", fields[0]):
            raise SystemExit(f"部署参数第 {number} 行无效，业务选项和凭据请放入各自挂载文件")
        values[name] = fields[0]
    if values.get("PLAZA_CUSTOMER_LAN", "0") not in ("0", "1"):
        raise SystemExit("PLAZA_CUSTOMER_LAN 只能是 0 或 1")
    for name in allowed | {"COMPOSE_PROFILES", "PLAZA_LAN_ADDRESS"}:
        os.environ.pop(name, None)
    for name in ("PLAZA_IMAGE_TAG", "PLAZA_WEB_IMAGE_TAG"):
        if name == "PLAZA_WEB_IMAGE_TAG" and name not in values:
            continue
        if not re.fullmatch("[0-9a-f]{40}", values.get(name, "")):
            raise SystemExit(f"{name} 必须使用 CI 发布的完整提交标识")
    return values


def _run(args: list[str], timeout: int = 150, capture: bool = False) -> str:
    """执行有超时的命令。错误交给命令自身报告，不展开环境或私密文件。"""
    result = subprocess.run(args, cwd=ROOT, check=True, timeout=timeout, text=True,
                            stdout=subprocess.PIPE if capture else None)
    return result.stdout or ""


def _private(path: Path) -> None:
    """部署用户和服务用户相同，拒绝共享可读的宿主凭据或配置。"""
    if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
        raise SystemExit(f"{path} 必须为部署用户独占的普通文件，权限 0600")


def _profiles(data: dict[str, Any], requested: list[str], b1_path: Path) -> list[str]:
    """按现场站点选择监控组件，仅从独立配置判断是否需要经营诊断执行服务。"""
    if data.get("b1") or data.get("ai", {}).get("b1"):
        raise SystemExit("请将 plaza.yaml 的 b1 和 ai.b1 移到同目录的 b1.yaml")
    site = parse_site(data["monitor"]["site"])
    profiles = set(requested)
    if site.lan_enabled:
        profiles.add("lan")
        os.environ["PLAZA_LAN_ADDRESS"] = f"{site.lan_bind}:{site.lan_port}"
        if "microsoft" in platform.release().lower():
            profiles.add("wsl")
    elif profiles.intersection({"lan", "wsl"}):
        raise SystemExit("启用 LAN 或回环服务需要 monitor.site.lanRtsp")
    if site.onvif_enabled:
        profiles.add("onvif")
    elif "onvif" in profiles:
        raise SystemExit("缺少启用的 monitor.site.onvif")
    b1 = {}
    if b1_path.exists() or b1_path.is_symlink():
        _private(b1_path)
        b1 = load_yaml(b1_path).get("b1", {})
        if not isinstance(b1, dict):
            raise SystemExit("b1.yaml 中的 b1 应为配置对象")
    if "execution" in b1:
        profiles.add("b1")
    elif "b1" in profiles:
        raise SystemExit("启用 b1 需要 b1.execution")
    return sorted(profiles)


def _signature(spec: dict[str, Any], name: str, data: dict[str, Any]) -> str:
    """只对服务实际消费的挂载文件取摘要。目录里的业务数据库、日志和缓存不触发更新。"""
    digest = hashlib.sha256()
    if name in {"web", "b1-worker"}:
        digest.update(spec["image"].encode())
    if name == "b1-worker":
        for policy in ("b1-worker-seccomp.json", "b1-worker.apparmor"):
            digest.update((ROOT / "deploy/config" / policy).read_bytes())
    for mount in spec.get("volumes", []):
        if mount["type"] != "bind":
            continue
        path = Path(mount["source"])
        if name == "monitor-gateway" and path.name == "plaza.yaml":
            digest.update(json.dumps(data["monitor"].get("gateway", {}), sort_keys=True).encode())
        elif path.is_file():
            digest.update(path.read_bytes())
        elif path.name in {"capture", "monitor", "lan", "onvif"} and mount.get("read_only"):
            for item in sorted(path.glob("*.json")):
                digest.update(item.read_bytes())
    return digest.hexdigest()


def _prepare(state: Path, secrets: Path) -> None:
    """创建明确的可写卷并提示可选资源缺失，避免将空挂载误判为已安装。"""
    folders = [state / name for name in ("runtime", "generated", "shop-data", "shop-data/monitor", "b1-threads",
               "a2-data", "models/monitor", "cache/web", "a2-occ", "a2-cutout",
               "lianjing/postgres", "lianjing/storage")]
    for folder in [state, *folders, secrets / "lianjing", secrets / "monitor/state", secrets / "monitor/devices"]:
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        if folder.is_symlink() or folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077:
            raise SystemExit(f"请确认 {folder} 由部署用户独占，权限 0700")
    for resource in ("a2-occ/package.json", "a2-cutout/bin/cf-vision", "a2-cutout/bin/cf-segment"):
        if not (state / resource).is_file():
            print("可选本地剪辑或抠图资源未安装", resource, flush=True)


def _publish(args: argparse.Namespace, config: Path, secrets: Path, state: Path, env: Path) -> None:
    """同一清单驱动检查与运行。派生文件变化时只重建相应消费者，验收失败保留原摘要。"""
    doc = config / "config/plaza.yaml"
    _private(doc)
    _private(secrets / "plaza.env")
    data = load_yaml(doc)
    profiles = _profiles(data, args.profile, doc.with_name("b1.yaml"))
    flags = [item for profile in profiles for item in ("--profile", profile)]
    command = ["docker", "compose", "--env-file", str(env), "-f", str(ROOT / "deploy/compose.yaml"), *flags]
    if args.customer_lan:
        # 顾客入口单独变更地址，Web 只需读取当前站点地址，不持有网关证书。
        (state / "lan/public").mkdir(parents=True, exist_ok=True, mode=0o700)
        command.extend(["-f", str(ROOT / "deploy/compose.edge-web.yaml")])
    manifest = json.loads(_run(command + ["config", "--format", "json"], capture=True))
    specs = manifest["services"]
    selected = {name for name, spec in specs.items() if spec.get("restart") != "no"}
    if not args.no_pull:
        _run(command + ["pull"], timeout=1800)
    images = sorted({spec["image"] for spec in specs.values()})
    for image in images:
        arch = _run(["docker", "image", "inspect", "--format", "{{.Os}}/{{.Architecture}}", image], capture=True)
        if arch.strip() != "linux/amd64":
            raise SystemExit(f"镜像架构不匹配 {image}")
    if "b1-worker" in selected:
        worker = specs["b1-worker"]
        # 与正式启动相同的用户及隔离策略。预检不挂载现场凭据和数据，不访问供应商。
        _run(["docker", "run", "--rm", "--pull", "never", "--network", "none", "--user", worker["user"],
              "--read-only", "--cap-drop", "ALL", "--pids-limit", str(worker["pids_limit"]),
              "--tmpfs", worker["tmpfs"][0], "--security-opt", "no-new-privileges",
              "--security-opt", "apparmor=plaza-b1-worker",
              "--security-opt", f"seccomp={ROOT}/deploy/config/b1-worker-seccomp.json", worker["image"], "--probe"], 45)
    # 在回环监听器启动前核对端口归属，旧栈在线时只允许迁移预演。
    running = set(_run(command + ["ps", "--services", "--status", "running"], capture=True).splitlines())
    if not args.check:
        from scripts.monitor.ports import MonitorPorts

        if running.intersection({"b1-tunnel", "b1-snapshot"}):
            raise SystemExit("请使用原发布清单停止旧 B1 隧道和快照服务，保留回滚配置")

        ports = MonitorPorts.from_monitor(data["monitor"])
        site = parse_site(data["monitor"]["site"])
        endpoints = {
            "web": [3189], "lianjing": [38180], "monitor-relay": [site.relay_port],
            "monitor-capture": [channel.port for channel in site.channels],
            "monitor-gateway": [ports.signaling, ports.rtsp, ports.media],
            "monitor-vision": [ports.snapshot], "monitor-lan-rtsp": [site.lan_port],
            "monitor-onvif": [entry["port"] for entry in site.onvif_devices.values()],
        }
        sockets = _run(["ss", "-H", "-lntu"], capture=True)
        bound = {int(line.split()[4].rsplit(":", 1)[-1]) for line in sockets.splitlines()}
        for name, expected in endpoints.items():
            if name in selected - running and bound.intersection(expected):
                raise SystemExit(f"{name} 端口被占用，请先确认旧服务及监听进程")
    for channel in parse_site(data["monitor"]["site"]).channels:
        _private(secrets / "monitor/capture" / f"{channel.name}.source.json")
    _run([sys.executable, "-B", "-m", "scripts.monitor.site_config", "--check-only",
          "--config", str(doc), "--runtime", str(state / "runtime"), "--private-state",
          str(secrets / "monitor/state"), "--source-dir", str(secrets / "monitor/capture")])
    tool = command + ["run", "--rm", "--no-deps"]
    config_job = tool + ["deploy-config", "node", "scripts/deploy/configure.mts"]
    if "b1" in profiles:
        config_job.append("--b1")
    if any((state / "lianjing/postgres").iterdir()):
        config_job.append("--existing")
    _run(config_job + ["--check", "--online"])
    if args.check and "lianjing" in running and (state / "generated/lianjing-check.env").is_file():
        _run(tool + ["lianjing-check"])
    _run(tool + ["-v", f"{state}/models:/var/lib/plaza/models:ro", "monitor-config", "python", "-B", "-m", "scripts.monitor.vision.service",
                 "--models", "/var/lib/plaza/models/monitor", "--prepare"])
    print("已核验镜像、挂载、摄像头、模型及百炼授权", flush=True)
    if args.check:
        print("预检完成。连镜账号、渠道与持续供帧在启动后验收，未提交付费请求。")
        return
    if shutil.which("systemctl") and Path("/run/systemd/system").exists():
        active = subprocess.run(["systemctl", "is-active", "--quiet", "plaza-live-web", "plaza-live-vision",
                                 "plaza-live-capture", "plaza-b1-tunnel", "plaza-b1-upload.socket",
                                 "plaza-b1-group.socket"], timeout=10)
        if active.returncode == 0:
            raise SystemExit("旧服务仍在运行。请完成预演、停写与离线迁移后再切换")
    _run(config_job)
    _run(tool + ["monitor-config"])
    marker = state / "generated/applied.json"
    previous = json.loads(marker.read_bytes()) if marker.is_file() else {}
    signatures = {name: _signature(specs[name], name, data) for name in selected}

    def start(names: list[str]) -> None:
        """按阶段执行健康等待。文件被原子替换后重新挂载，保留未变容器与业务卷。"""
        for recreate in (False, True):
            batch = [name for name in names if name in selected and
                     (previous.get(name) is not None and previous.get(name) != signatures[name]) == recreate]
            if batch:
                _run(command + ["up", "--no-build", "--pull", "never", "--no-deps", "-d", "--wait",
                                "--wait-timeout", "160", *(["--force-recreate"] if recreate else []), *batch], 190)

    start(["lianjing-dns", "lianjing-db"])
    start(["lianjing"])
    _run(tool + ["lianjing-init"])
    _run(tool + ["lianjing-check"])
    # 仅关闭本项目上一次实际启用、本次明确移除的可选服务。
    removed = set(previous).difference(selected)
    if removed:
        available = set(_run(command + ["--profile", "*", "config", "--services"], capture=True).splitlines())
        if targets := sorted(removed.intersection(available)):
            _run(command + ["--profile", "*", "stop", *targets])
    start(["monitor-device-manager", "monitor-relay", "monitor-capture", "monitor-lan-rtsp"])
    start(["monitor-encoder", "monitor-gateway", "monitor-onvif", "monitor-rtsp-loopback"])
    start(["monitor-vision"])
    # 轮换协议、凭据或关闭服务时先停领，防止旧执行器领取新版本任务。
    if "b1-worker" in running and "b1-worker" in selected and (
        previous.get("b1-worker") != signatures["b1-worker"] or previous.get("web") != signatures["web"]
    ):
        _run(command + ["stop", "b1-worker"])
    start(["web"])
    start(["b1-worker"])
    _run([sys.executable, "scripts/deploy/verify.py", "--env-file", str(env), *flags, "--timeout", "90"])
    tmp = marker.with_suffix(".tmp")
    tmp.write_text(json.dumps(signatures, sort_keys=True), encoding="utf-8")
    tmp.replace(marker)
    print("发布和验收完成，未发起付费生成。")


def main() -> None:
    """确保 Compose 与预检使用相同的目录、用户和互斥锁。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=ROOT / "deploy/.env")
    parser.add_argument("--check", action="store_true", help="预检，不启动长期服务")
    parser.add_argument("--no-pull", action="store_true", help="只用已导入的 CI 镜像")
    parser.add_argument("--profile", action="append", default=[], choices=["b1", "lan", "onvif", "wsl"])
    args = parser.parse_args()
    env = args.env_file.resolve()
    values = _env_file(env)
    args.customer_lan = values.get("PLAZA_CUSTOMER_LAN") == "1"
    if os.getuid() != int(values.get("PLAZA_UID", "1000")) or os.getgid() != int(values.get("PLAZA_GID", "1000")):
        raise SystemExit("请以 PLAZA_UID 和 PLAZA_GID 指定的部署用户执行")
    config = Path(values.get("PLAZA_CONFIG_ROOT", "/etc/nfc-agent-plaza"))
    secrets = Path(values.get("PLAZA_SECRETS_ROOT", "/etc/nfc-agent-plaza/secrets"))
    state = Path(values.get("PLAZA_STATE_ROOT", "/var/lib/nfc-agent-plaza"))
    if any(not path.is_absolute() for path in (config, secrets, state)):
        raise SystemExit("部署根目录必须为绝对路径")
    os.umask(0o077)
    _prepare(state, secrets)
    with (state / ".deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        _publish(args, config, secrets, state, env)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        raise SystemExit(f"发布中止 {type(error).__name__}，请检查配置、挂载和容器状态") from None
