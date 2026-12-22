"""标定隔离验收进程。只接受测试目录中的计划和 stdin 命令，使用真实的 P1 文件锁与进度库。"""

import sys
from contextlib import ExitStack
from pathlib import Path

from traffic.config import load_plan
from traffic.maintenance import camera_access
from traffic.store import Store
from traffic.types import HeatDelta


def run(root: Path, analysis: bool) -> None:
    """持有真实的计划及维护锁，按父进程要求提交已观测秒或缺测秒。

    :param root: 独立临时目录。
    :param analysis: 是否启用临时 P1 写入器。
    """
    path = root / "config" / "traffic.json"
    plan = load_plan(path)
    with camera_access(root / "runtime", path, plan), ExitStack() as stack:
        store = None
        if analysis:
            store = stack.enter_context(Store(root / "traffic.sqlite", plan.shop, plan.gateway))
            for channel in plan.channels.values():
                store.bind(channel.key, channel.revision, channel.fingerprint, plan.start)
        print(plan.channels["door"].version, flush=True)
        for command in sys.stdin:
            if store is None:
                raise ValueError("普通监控桥不得提交统计")
            at, valid = command.split()
            for channel in plan.channels.values():
                store.write(channel.key, channel.version, int(at), "fixture.1", channel.kinds,
                            valid=float(valid), supplied=True, heat=HeatDelta() if channel.heatmap else None)
            print("ok", flush=True)


if __name__ == "__main__":
    run(Path(sys.argv[1]), sys.argv[2] == "analysis")
