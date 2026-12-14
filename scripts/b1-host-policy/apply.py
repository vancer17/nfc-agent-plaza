"""在 B1 专用 Host 的虚拟环境中应用或撤回 v2.0.0 交互规则。"""
import argparse
from importlib.metadata import distribution
from pathlib import Path
import subprocess
import sys


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restore", action="store_true", help="恢复上游 v2.0.0 规则")
    restore = parser.parse_args().restore
    dist = distribution("qwenpaw-data-host-core")
    if dist.version != "2.0.0" or sys.prefix == sys.base_prefix:
        raise SystemExit("请用 B1 专用的 qwenpaw-data-host-core 2.0.0 虚拟环境运行。")
    root = dist.locate_file("qwenpaw_data/host/core")
    diff = Path(__file__).with_name("v2.0.0.patch")
    common = ["patch", "--force", "--fuzz=0", "--no-backup-if-mismatch", "-p1", "-i", str(diff.resolve())]
    direction = ["--reverse"] if restore else []
    opposite = [] if restore else ["--reverse"]
    def matches(options: list[str]) -> bool:
        return subprocess.run([*common, *options, "--dry-run"], cwd=root, capture_output=True).returncode == 0
    if matches(direction):
        subprocess.run([*common, *direction], cwd=root, check=True)
    elif not matches(opposite):
        raise SystemExit("包内内容与固定版本补丁不符；未写入任何文件。")
    print("已恢复上游规则。" if restore else "B1 经营诊断规则已就绪。")


if __name__ == "__main__":
    main()
