"""在 B1 专用 Host 的虚拟环境中应用或撤回 v2.0.0 交互规则。"""
import argparse
from importlib.metadata import distribution
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory


POLICY = Path(__file__).resolve().with_name("v2.0.0.patch")
UPGRADE = POLICY.with_name("v2.0.0-skip-upgrade.patch")
TARGETS = ("prompts/AGENT.md", "agent/tools/ask_user_question.py")


def patch(root: Path, diff: Path, reverse=False, dry_run=True) -> bool:
    command = ["patch", "--silent", "--force", "--fuzz=0", "--no-backup-if-mismatch", "-p1", "-i", str(diff)]
    if reverse:
        command.append("--reverse")
    if dry_run:
        command.append("--dry-run")
    return subprocess.run(command, cwd=root, check=not dry_run, capture_output=dry_run).returncode == 0


def plan(root: Path, restore: bool) -> list[tuple[Path, bool]]:
    if patch(root, POLICY, restore):
        return [(POLICY, restore)]
    if patch(root, POLICY, not restore):
        return []
    # 旧版 B1 只更新说明。先在副本上验证升级后能完整逆用新版补丁，避免混合版本或局部自定义被覆盖。
    if UPGRADE.is_file() and patch(root, UPGRADE):
        with TemporaryDirectory() as folder:
            stage = Path(folder)
            for target in TARGETS:
                (stage / target).parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(root / target, stage / target)
            patch(stage, UPGRADE, dry_run=False)
            if patch(stage, POLICY, reverse=True):
                return [(UPGRADE, False)] + ([(POLICY, True)] if restore else [])
    raise SystemExit("包内内容与固定版本补丁不符，未写入任何文件。")


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--restore", action="store_true", help="恢复上游 v2.0.0 规则")
    parser.add_argument("--check", action="store_true", help="检查兼容性并输出将应用的补丁，不改动已安装文件")
    args = parser.parse_args()
    dist = distribution("qwenpaw-data-host-core")
    if dist.version != "2.0.0" or sys.prefix == sys.base_prefix:
        raise SystemExit("请用 B1 专用的 qwenpaw-data-host-core 2.0.0 虚拟环境运行。")
    root = Path(dist.locate_file("qwenpaw_data/host/core"))
    steps = plan(root, args.restore)
    if args.check:
        print("、".join(("撤回 " if reverse else "应用 ") + diff.name for diff, reverse in steps) or "无需改动。")
        return
    for diff, reverse in steps:
        patch(root, diff, reverse, dry_run=False)
    print("已恢复上游规则。" if args.restore else "B1 经营诊断规则已就绪。")


if __name__ == "__main__":
    main()
