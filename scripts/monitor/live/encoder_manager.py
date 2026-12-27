"""在单个容器中监督每个编码通道，保留按通道独立重连和重启的边界。"""

from __future__ import annotations

import argparse
import os
import signal
import subprocess
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

from .encoder import Channel, channels


@dataclass(slots=True)
class _Worker:
    """一路编码子进程及下一次允许重启的时间。"""

    channel: Channel
    process: subprocess.Popen[bytes] | None = None
    retry_at: float = 0.0
    delay: float = 1.0
    started_at: float = field(default_factory=float)


def _environment() -> dict[str, str]:
    """只继承进程运行必需变量，避免把工作台密钥传入媒体子进程。"""
    allowed = (
        "PATH",
        "HOME",
        "LANG",
        "LC_ALL",
        "TMPDIR",
        "SHOP_DATA_DIR",
        "PLAZA_CONFIG_FILE",
        "SSL_CERT_FILE",
        "SSL_CERT_DIR",
    )
    return {name: os.environ[name] for name in allowed if os.environ.get(name)}


def _start(worker: _Worker, config: Path) -> None:
    """启动单通道编码进程；参数与手工运行 encoder 模块保持一致。"""
    worker.process = subprocess.Popen(
        [
            sys.executable,
            "-B",
            "-m",
            "scripts.monitor.live.encoder",
            "--config",
            str(config),
            "--channel",
            worker.channel.name,
        ],
        env=_environment(),
        stdin=subprocess.DEVNULL,
    )
    worker.started_at = time.monotonic()


def supervise(config: Path) -> None:
    """持续监督所有配置通道；退出信号到达时先正常终止再回收子进程。"""
    requested = False

    def stop(*_: object) -> None:
        """把系统停止信号转为协作式退出，避免留下未回收的 FFmpeg 子进程。"""
        nonlocal requested
        requested = True

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, stop)
    workers = [_Worker(channel=item) for item in channels(config)]
    try:
        while not requested:
            now = time.monotonic()
            for worker in workers:
                if worker.process is not None:
                    code = worker.process.poll()
                    if code is None:
                        continue
                    elapsed = now - worker.started_at
                    worker.process = None
                    worker.delay = 1.0 if elapsed >= 30 else min(30.0, worker.delay * 2)
                    worker.retry_at = now + worker.delay
                    print(
                        f"编码通道 {worker.channel.name} 退出 code={code} 等待={worker.delay:.0f}s",
                        flush=True,
                    )
                if worker.process is None and now >= worker.retry_at:
                    try:
                        _start(worker, config)
                        print(f"编码通道 {worker.channel.name} 已启动", flush=True)
                    except OSError:
                        worker.delay = min(30.0, max(1.0, worker.delay * 2))
                        worker.retry_at = now + worker.delay
            time.sleep(0.25)
    finally:
        for worker in workers:
            if worker.process and worker.process.poll() is None:
                worker.process.terminate()
        deadline = time.monotonic() + 5
        for worker in workers:
            process = worker.process
            if not process:
                continue
            try:
                process.wait(timeout=max(0.1, deadline - time.monotonic()))
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()


def main() -> None:
    """读取编码配置并启动常驻监督循环。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    supervise(args.config)


if __name__ == "__main__":
    main()
