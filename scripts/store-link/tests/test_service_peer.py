"""双网络测试对端。分别启动一份实际节点服务，只有 A 具有客流只读接口。"""

import asyncio
import logging
import os
import resource
import socket
import sys
import time
from pathlib import Path
from unittest.mock import patch

from plaza_mqtt import Route
from plaza_mqtt.transport import Session

from store_link import Service, Settings, serve


def internet_sockets() -> int:
    """读取测试进程自己的描述符，统计仍被持有的 IPv4、IPv6 套接字。"""
    total = 0
    for item in Path("/proc/self/fd").iterdir():
        try:
            if not item.is_socket():
                continue
            with socket.socket(fileno=os.dup(int(item.name))) as sock:
                if sock.family in {socket.AF_INET, socket.AF_INET6}:
                    total += 1

        except (FileNotFoundError, PermissionError):
            continue
    return total


async def main(root: Path, side: str) -> None:
    """使用受限测试身份，不加载任何系统部署配置。

    :param root: 受控联调目录。
    :param side: 当前测试端。
    """
    device = root / side
    cfg = Settings(
        device / "link",
        device,
        root / "issuer" / "issuer.pub",
        root / "status.bin",
        root / "membership.bin",
        Route(root / "ca.crt", local=True),
        "demo-merchant",
        device / "web.sock",
        os.getuid(),
        root / "traffic" / "summary.sock" if side == "A" else None,
        os.getuid(),
    )
    started = time.monotonic()
    stop = asyncio.Event()
    node = Service(cfg)
    task = asyncio.create_task(serve(node, stop))
    try:
        while not (root / "done").exists() and not task.done():
            if not node.changing.locked() and not node.ledger.status().enabled:
                assert node.runner is None and node.pair_job is None
                assert internet_sockets() == 0
            await asyncio.sleep(0.15)
    finally:
        stop.set()
        await task
        assert internet_sockets() == 0
        print("PASS no active IP sockets after shutdown", side)
        usage = resource.getrusage(resource.RUSAGE_SELF)
        print(
            side,
            "elapsed s",
            round(time.monotonic() - started, 2),
            "CPU s",
            round(usage.ru_utime + usage.ru_stime, 2),
            "peak RSS KiB",
            usage.ru_maxrss,
        )


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO)
    logging.getLogger("aioice").setLevel(logging.WARNING)
    released: list[tuple[int, int]] = []
    stop_session = Session.__exit__

    def measure(session: Session, exc: object, *other: object) -> None:
        """调用原始退场方法，仅采集本次已释放连接的协议层字节数。

        :param session: 真实测试连接。
        :param exc: 是否因错误退出。
        :param other: 其他退出参数。
        """
        stop_session(session, exc, *other)
        assert session.released
        released.append((session.mqtt_sent_bytes, session.mqtt_received_bytes))

    with patch.object(Session, "__exit__", measure):
        asyncio.run(main(Path(sys.argv[1]), sys.argv[2]))
    print(sys.argv[2], "MQTT released sessions (sent, received) bytes", released)
