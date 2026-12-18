"""P2-R0-M0/M1 的临时 USB 出口，只在开发机回环地址接收 TLS 字节流。

手机以系统 nc 连接固定部署，TLS 握手、CA 与 MQTT 认证由本机受测客户端处理。
不在手机监听，不把账号写入 adb 命令，不解析或记录转发内容。
"""

import os
import select
import signal
import socket
import subprocess
import time
from contextlib import ExitStack
from pathlib import Path
from types import FrameType

from plaza_mqtt import Route

MAX_LINKS = 8


def run() -> None:
    """为两种传输各开一个随机本地端口，结束时收回本次的全部连接和子进程。"""
    broker = Route(Path()).host
    subprocess.run(
        ["adb", "-d", "shell", "-T", "test", "-x", "/system/bin/nc"], check=True
    )
    stopping = False

    def stop(_signum: int, _frame: FrameType | None) -> None:
        """标记退出，避免在创建子进程的中途抛出异常。

        :param _signum: 系统停止信号。
        :param _frame: 信号到达时的栈帧。
        """
        nonlocal stopping
        stopping = True

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    listeners: dict[socket.socket, int] = {}
    links: list[subprocess.Popen[bytes]] = []
    deadline = time.monotonic() + 3600
    with ExitStack() as stack:
        for port in (8883, 8084):
            listener = stack.enter_context(socket.create_server(("127.0.0.1", 0)))
            listeners[listener] = port
            print(
                f"127.0.0.1:{listener.getsockname()[1]} -> Android -> {broker}:{port}"
            )
        print(f"PID={os.getpid()}，最多运行一小时，Ctrl+C 提前停止", flush=True)
        try:
            while not stopping and time.monotonic() < deadline:
                links = [link for link in links if link.poll() is None]
                readable, _, _ = select.select(list(listeners), [], [], 0.25)
                for listener in readable:
                    client, _ = listener.accept()
                    with client:
                        if len(links) < MAX_LINKS:
                            command = [
                                "adb",
                                "-d",
                                "shell",
                                "-T",
                                "/system/bin/nc",
                                "-w",
                                "10",
                                "-W",
                                "90",
                                "-q",
                                "1",
                                broker,
                                str(listeners[listener]),
                            ]
                            links.append(
                                subprocess.Popen(
                                    command,
                                    stdin=client.fileno(),
                                    stdout=client.fileno(),
                                )
                            )
        finally:
            for link in links:
                link.terminate()
            for link in links:
                try:
                    link.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    link.kill()
                    link.wait()


if __name__ == "__main__":
    run()
