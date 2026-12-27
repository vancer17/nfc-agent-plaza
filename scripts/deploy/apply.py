"""准备主机目录、渲染监控私有配置并从预构建镜像启动 Compose 栈。"""

from __future__ import annotations

import argparse
import os
import shlex
import shutil
import subprocess
from pathlib import Path


def _env_file(path: Path) -> dict[str, str]:
    """读取简单的 KEY=VALUE 部署文件，不执行文件中的 shell 代码。"""
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        item = line.strip()
        if not item or item.startswith("#") or "=" not in item:
            continue
        name, value = item.split("=", 1)
        parsed = shlex.split(value, comments=True)
        values[name.strip()] = parsed[0] if parsed else ""
    return values


def _compose(root: Path, env_file: Path, dev: bool) -> list[str]:
    """构造 Compose 命令；生产模式不加载开发构建覆盖文件。"""
    if not shutil.which("docker"):
        raise SystemExit("未找到 docker。请先安装 Docker Engine 与 Compose v2。")
    command = ["docker", "compose", "--env-file", str(env_file), "-f", str(root / "deploy/compose.yaml")]
    if dev:
        command.extend(["-f", str(root / "deploy/compose.dev.yaml")])
    return command


def _run(command: list[str], root: Path) -> None:
    """执行部署命令并保留原生错误码，不输出环境文件内容。"""
    subprocess.run(command, cwd=root, check=True)


def main() -> None:
    """校验宿主路径后依次渲染配置、拉取镜像并启动服务。"""
    root = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=root / "deploy/.env")
    parser.add_argument("--dev", action="store_true")
    parser.add_argument("--no-pull", action="store_true")
    parser.add_argument("--skip-render", action="store_true")
    parser.add_argument("--skip-restart", action="store_true", help="仅确保容器运行，不重启配置消费者")
    parser.add_argument("--profile", action="append", default=[])
    parser.add_argument("services", nargs="*")
    args = parser.parse_args()
    env_file = args.env_file.resolve()
    if not env_file.is_file():
        raise SystemExit(f"缺少部署参数文件 {env_file}，请先从 deploy/.env.example 复制。")
    values = _env_file(env_file)
    target_uid = int(values.get("PLAZA_UID", "1000"))
    target_gid = int(values.get("PLAZA_GID", "1000"))
    config_root = Path(values.get("PLAZA_CONFIG_ROOT", "/etc/nfc-agent-plaza"))
    secrets_root = Path(values.get("PLAZA_SECRETS_ROOT", str(config_root / "secrets")))
    state_root = Path(values.get("PLAZA_STATE_ROOT", "/var/lib/nfc-agent-plaza"))
    required = [config_root / "config/plaza.yaml", config_root / "monitor/site.yaml", secrets_root / "web.env"]
    for path in required:
        if not path.is_file():
            raise SystemExit(f"缺少生产配置或密钥文件：{path}")
        info = path.stat()
        if info.st_uid != target_uid or info.st_mode & 0o077:
            raise SystemExit(f"{path} 必须属于 PLAZA_UID={target_uid} 且权限不向其他用户开放。")
    for folder in (
        state_root,
        state_root / "runtime",
        state_root / "shop-data",
        state_root / "a2-data",
        state_root / "b1-data",
        state_root / "models/monitor",
        state_root / "cache/web",
        state_root / "a2-occ",
        state_root / "a2-cutout",
        state_root / "b1-run",
        secrets_root / "monitor/capture",
    ):
        folder.mkdir(parents=True, exist_ok=True, mode=0o700)
        os.chmod(folder, 0o700)
        if os.geteuid() == 0:
            os.chown(folder, target_uid, target_gid)
        elif folder.stat().st_uid != target_uid:
            raise SystemExit(f"目录 {folder} 不属于 PLAZA_UID={target_uid}，请先用管理员修正所有权。")
    command = _compose(root, env_file, args.dev)
    for profile in args.profile:
        command.extend(["--profile", profile])
    if not args.no_pull and not args.dev:
        _run(command + ["pull"], root)
    if not args.skip_render:
        _run(command + ["run", "--rm", "--no-deps", "monitor-config"], root)
    target = ["up", "-d", "--remove-orphans", *args.services]
    _run(command + target, root)
    if not args.skip_restart and not args.services:
        consumers = [
            "web",
            "monitor-relay",
            "monitor-capture",
            "monitor-encoder",
            "monitor-gateway",
            "monitor-vision",
            "monitor-lan-rtsp",
            "monitor-onvif",
        ]
        if "b1" in args.profile:
            consumers.extend(["b1-tunnel", "b1-snapshot"])
        _run(command + ["restart", *consumers], root)


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode) from None
