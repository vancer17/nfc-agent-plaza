"""P1 同账号只读快照服务。热度与按需同帧预览各自监听，互不等待。"""

import fcntl
import json
import math
import os
import select
import socket
import stat
import struct
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from threading import Thread

from camera_edge import private_dir

from .config import Plan


def check_peer(connection: socket.socket) -> None:
    """双向检查 Unix 对端账号，拒绝目录外的其他本机用户。

    :param connection: 已建立的本机连接。
    :raises PermissionError: 对端用户与当前运行账号不一致。
    """
    _, uid, _ = struct.unpack("iII", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != os.getuid():
        raise PermissionError("本机快照接口仅限采集账号")


def read_line(connection: socket.socket, limit: int) -> dict[str, object]:
    """每次短连接只消费一条有界 JSON 消息，分段发送不延长总期限。

    :param connection: 已设置总超时的本机连接。
    :param limit: 最大字节数，包含行尾。
    :returns: 单次请求或响应对象。
    """
    deadline = time.monotonic() + (connection.gettimeout() or .25)
    data = bytearray()
    while not data.endswith(b"\n"):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or len(data) >= limit:
            raise OSError("快照消息过长或超时")
        connection.settimeout(remaining)
        part = connection.recv(limit - len(data))
        if not part:
            raise OSError("快照消息不完整")
        data.extend(part)
    result = json.loads(data)
    if not isinstance(result, dict):
        raise OSError("快照消息格式无效")
    return result


def scope(plan: Plan, channel: str) -> dict[str, object]:
    """协议绑定整份授权有效期和当前通道的来源、规则、画幅及遮挡修订。

    :param plan: 读取端或分析端的当前计划。
    :param channel: 机位标识。
    :returns: 授权范围和待核验的标定版本。
    """
    source = plan.channels.get(channel)
    if not source:
        raise PermissionError("未授权的机位")
    return {"shop": plan.shop, "gateway": plan.gateway, "start": plan.start, "end": plan.end,
            "channel": channel, "version": source.version}


@contextmanager
def serve_snapshot(runtime: Path, name: str, respond: Callable[[socket.socket], None],
                   *, expire: Callable[[], float | None] | None = None) -> Iterator[None]:
    """单独的有界监听线程负责 I/O 及空闲清理，慢请求不占用推理线程。

    :param runtime: P0 的私有运行目录。
    :param name: 服务端固定的套接字文件名。
    :param respond: 处理通过账号校验的单次请求。
    :param expire: 清除失效引用并返回下一次到期前的秒数，无租约时阻塞等待连接。
    :yields: 本轮监听线程已启动。
    """
    private_dir(runtime)
    path = runtime / name

    def listen() -> None:
        """单线程串行短请求，超时或请求端离开即回收连接。"""
        ready = select.poll()
        ready.register(stop, select.POLLIN)
        ready.register(server, select.POLLIN)
        while True:
            timeout = expire() if expire else None
            events = ready.poll(None if timeout is None else math.ceil(timeout * 1000))
            if any(fd == stop for fd, _ in events):
                return
            if not events:
                continue
            try:
                connection, _ = server.accept()
                with connection:
                    connection.settimeout(.25)
                    check_peer(connection)
                    respond(connection)
            except OSError:
                continue

    with (socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server,
          path.with_suffix(".lock").open("ab") as lock):
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if path.is_socket() and stat.S_ISSOCK(path.lstat().st_mode):
            path.unlink()  # 持有独占锁后才清理上次异常退出遗留的套接字。
        server.bind(str(path))
        original = path.lstat()
        try:
            path.chmod(0o600)
            server.listen(8)
            server.setblocking(False)
            stop = os.eventfd(0, os.EFD_CLOEXEC)
            worker = Thread(target=listen, name=path.stem)
            try:
                worker.start()
                try:
                    yield
                finally:
                    os.eventfd_write(stop, 1)
                    worker.join()
            finally:
                os.close(stop)
        finally:
            if path.is_socket() and os.path.samestat(path.lstat(), original):
                path.unlink()
