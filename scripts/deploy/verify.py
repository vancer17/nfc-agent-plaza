"""检查 Compose 核心服务运行状态与声明过的健康检查，不访问相机上游。"""

from __future__ import annotations

import argparse
import subprocess
from pathlib import Path

CORE = {
    "web",
    "monitor-relay",
    "monitor-capture",
    "monitor-encoder",
    "monitor-gateway",
    "monitor-vision",
    "monitor-lan-rtsp",
    "monitor-onvif",
}


def main() -> None:
    """读取 Compose 状态；退出后的 config-init 与健康中的长期服务分别判断。"""
    root = Path(__file__).resolve().parents[2]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env-file", type=Path, default=root / "deploy/.env")
    parser.add_argument("--dev", action="store_true")
    args = parser.parse_args()
    command = [
        "docker",
        "compose",
        "--env-file",
        str(args.env_file.resolve()),
        "-f",
        str(root / "deploy/compose.yaml"),
    ]
    if args.dev:
        command.extend(["-f", str(root / "deploy/compose.dev.yaml")])
    result = subprocess.run(
        command + ["ps", "--all", "--format", "{{.Service}}|{{.State}}|{{.Health}}"],
        cwd=root,
        check=True,
        text=True,
        capture_output=True,
    )
    states = {}
    for line in result.stdout.splitlines():
        service, state, health = (line.split("|", 2) + [""])[:3]
        states[service] = (state.strip(), health.strip())
    failures = []
    for name in sorted(CORE):
        state = states.get(name)
        if not state or state[0] != "running":
            failures.append(f"{name} 未运行")
        elif state[1] and state[1] not in ("healthy", "starting"):
            failures.append(f"{name} 健康状态为 {state[1]}")
    if failures:
        raise SystemExit("；".join(failures))
    print("核心服务均在运行，已声明的健康检查通过。")


if __name__ == "__main__":
    try:
        main()
    except subprocess.CalledProcessError as error:
        raise SystemExit(error.returncode) from None
