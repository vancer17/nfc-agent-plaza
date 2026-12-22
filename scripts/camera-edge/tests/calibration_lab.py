"""标定浏览器验收用的临时双路工作站。仅管理本脚本启动的子进程，不接入系统服务或真实摄像头。"""

import asyncio
import os
import subprocess
import sys
from pathlib import Path
from threading import Thread

from camera_edge import watch_directory
from traffic.calibration_access import Authority
from traffic.calibration_publish import MONITOR, TRAFFIC, Services
from traffic.calibration_server import Controller, serve

from .test_native import native_fixture
from .test_traffic_monitor import _setup, _Source


class Lab(Services):
    """真实桥与 P1 运行在临时目录，P0 只使用合成供帧。"""

    def __init__(self, root: Path, app: Path, origin: str) -> None:
        """从独立程序目录启动监控桥和 CPU 分析。

        :param root: 已由调用方隔离的可写测试目录。
        :param app: 由离线安装流程组装的只读程序目录。
        :param origin: 专用回环测试站点。
        """
        self.root, self.app = root, app
        self.origin = origin
        self.config = _setup(root / "config", continuous=True)
        self.db = root / "traffic.sqlite"
        self.bridge = root / "monitor.sock"
        self.units: dict[str, subprocess.Popen[bytes]] = {}

    def running(self) -> frozenset[str]:
        """以实际进程退出状态为准。"""
        return frozenset(unit for unit, proc in self.units.items() if proc.poll() is None)

    def start(self, units: frozenset[str]) -> None:
        """按正式安装的依赖边界启动两类临时进程。

        :param units: 本次需要启动的临时服务。
        :raises RuntimeError: 监控或分析未能在限定时间内就绪。
        """
        common = ["--config", str(self.config), "--db", str(self.db)]
        commands = {
            MONITOR: ["monitor", *common, "--runtime", str(self.root), "--socket", str(self.bridge),
                      "--allow-channel", "a", "--allow-channel", "b"],
            TRAFFIC: ["traffic", *common, "--model", str(self.app / "models/yolox_s.xml"),
                      "serve", "--runtime", str(self.root)],
        }
        if os.environ.get("CALIBRATION_VIDEO") == "1":
            commands[MONITOR].extend(["--stream-socket", str(self.root / "live.sock"),
                                     "--access-dir", str(self.root / "accounts"), "--origin", self.origin])
        for name in units - self.running():
            python = sys.executable if name == MONITOR else str(self.app / "traffic-python.sh")
            self.units[name] = subprocess.Popen([python, "-B", "-m", *commands[name]])

        async def wait_ready() -> None:
            """先订阅再读初态，重启后只认可当前套接字，数据库会跨进程保留。

            :raises RuntimeError: 预期服务在准备期间退出。
            :raises TimeoutError: 本次验收启动超时。
            """
            changed = asyncio.Event()
            async with asyncio.timeout(12):
                with watch_directory(self.root, changed.set, suffixes=(".sock",)):
                    while ((MONITOR in units and not self.bridge.is_socket())
                           or (TRAFFIC in units and not (self.root / "traffic-analysis.sock").is_socket())):
                        if not units <= self.running():
                            raise RuntimeError("隔离进程已经退出")
                        await changed.wait()
                        changed.clear()

        try:
            asyncio.run(wait_ready())
        except TimeoutError as exc:
            raise RuntimeError("隔离进程没有就绪") from exc

    def stop(self, units: frozenset[str]) -> None:
        """退出本脚本创建的子进程，保留临时库供验收。"""
        for unit in units & self.running():
            self.units[unit].terminate()
        for unit in units:
            self.units[unit].wait(10)


async def run_lab(root: Path, control: Controller) -> None:
    """可选原画幅使用相同的采集代次和源时钟，两路均为合成房间。"""
    if os.environ.get("CALIBRATION_VIDEO") == "1":
        async with native_fixture(root):
            await serve(root / "calibration.sock", control)
    else:
        await serve(root / "calibration.sock", control)


def main() -> None:
    """仅在全新私有目录内运行，标定任务、账号、计划、进度与服务均为临时实例。"""
    os.umask(0o077)
    root, app = Path(sys.argv[1]), Path(sys.argv[2])
    origin = sys.argv[3]
    if (not root.is_absolute() or not app.is_absolute() or not (app / "models/yolox_s.xml").is_file()
            or not origin.startswith("http://127.0.0.1:")
            or root.is_symlink() or root.stat().st_mode & 0o077
            or any(p.is_symlink() or p.name not in {"media", "shops"} for p in root.iterdir())):
        raise ValueError("只允许临时本机标定验收")
    for name in ("config", "accounts", "shops", "state"):
        (root / name).mkdir(mode=0o700, exist_ok=name == "shops")
    lab = Lab(root, app, origin)
    authority = Authority(root / "accounts/monitor.sqlite", root / "shops/shops.sqlite", origin, lab.bridge)
    control = Controller(lab.config, root, lab.db, root / "state", authority, services=lab)
    with _Source(root, home=lab.config.parent) as feed:
        thread = Thread(target=feed.serve_forever, daemon=True)
        thread.start()
        try:
            lab.start(frozenset({MONITOR, TRAFFIC}))
            asyncio.run(run_lab(root, control))
        finally:
            lab.stop(lab.running())
            feed.shutdown()
            thread.join(2)


if __name__ == "__main__":
    main()
