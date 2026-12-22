"""门店互联只读服务的 Linux 入口，独立于摄像头、分析计划和监控桥的生命周期。

只接受本机获准 UID 的短请求。每次连接一行 UTF-8 JSON，不提供历史、通用
查询或设置能力。调用方负责核实配对、授权代次、起点和截止时间。
"""

import argparse
import json
import logging
import os
import re
import signal
import socket
import sqlite3
import struct
import time
from collections.abc import Callable
from contextlib import closing
from pathlib import Path
from threading import Event
from types import FrameType
from urllib.parse import urlsplit

from camera_edge import bind_local

from .sharing_store import WINDOW_MS, SharingStore, SourceInvalid, unique_fields

_Responder = Callable[[SharingStore, bytes], dict[str, object]]
_LOG = logging.getLogger(__name__)
_LIMIT = 2048  # 仅限主体、操作、绑定摘要和授权起点。
_TIMEOUT = .5  # 本机短请求读写预算，单位为秒。


def answer(store: SharingStore, line: bytes) -> dict[str, object]:
    """只接受精确的操作字段，服务端独立决定统计窗口。

    :param store: 来自启动参数的本机只读仓储。
    :param line: UTF-8 单行请求。
    :returns: 受限投影或不含敏感细节的固定错误码。
    """
    try:
        data = json.loads(line.decode("utf-8"), object_pairs_hook=unique_fields)
        if not isinstance(data, dict):
            raise SourceInvalid
        owner = data.get("owner")
        if not isinstance(owner, str) or not 1 <= len(owner) <= 256 or not owner.isprintable():
            raise SourceInvalid
        if data.keys() == {"op", "owner"} and data["op"] == "sources":
            return {"sources": store.sources(owner)}
        if data.keys() != {"op", "owner", "source", "since"} or data["op"] != "summary":
            raise SourceInvalid
        source, since = data["source"], data["since"]
        now = time.time_ns() // 1_000_000
        if (not isinstance(source, str) or not re.fullmatch("[a-f0-9]{64}", source)
                or type(since) is not int or not 0 <= since <= now):
            raise SourceInvalid
        summary = store.summary(owner, source, since, now)
        current = time.time_ns() // 1_000_000
        if current < now or current // WINDOW_MS != now // WINDOW_MS:
            return {"error": "unavailable"}
        return {"summary": summary}
    except (SourceInvalid, PermissionError):
        return {"error": "source_invalid"}
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError, sqlite3.Error, OSError):
        return {"error": "unavailable"}


def _client(peer: socket.socket, uid: int, store: SharingStore, respond: _Responder) -> None:
    """在解析任何输入之前核对内核提供的连接凭据，限制请求字节数和总时长。

    :param peer: 已建立的 Unix 流连接。
    :param uid: 唯一可信节点服务账号。
    :param store: 已固定路径的客流仓储。
    :param respond: 此端点唯一允许的协议处理函数。
    """
    _, client, _ = struct.unpack("iII", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if client != uid:
        return
    line = bytearray()
    deadline = time.monotonic() + _TIMEOUT
    while b"\n" not in line:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or len(line) >= _LIMIT:
            return
        peer.settimeout(remaining)
        part = peer.recv(_LIMIT - len(line))
        if not part:
            return
        line.extend(part)
    if line.index(b"\n") != len(line) - 1:
        return
    result = respond(store, bytes(line))
    peer.settimeout(_TIMEOUT)
    peer.sendall(json.dumps(result, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode() + b"\n")


def serve(listener: socket.socket, uid: int, store: SharingStore, stop: Event,
          respond: _Responder = answer) -> None:
    """串行处理单节点的短查询，慢调用不能派生无界任务或长期占用数据库。

    :param listener: 私有或由系统激活的监听端点。
    :param uid: 允许连接的本机账号。
    :param store: 固定本机数据源。
    :param stop: 关闭通知，当前连接处理完毕后退出。
    :param respond: 此端点唯一允许的协议处理函数。
    """
    listener.setblocking(True)
    while not stop.is_set():
        try:
            peer, _ = listener.accept()
        except OSError:
            if stop.is_set():
                return
            raise
        with peer:
            try:
                _client(peer, uid, store, respond)
            except (OSError, UnicodeError):
                _LOG.debug("客流短连接已中断")


def run_endpoint(respond: _Responder, description: str | None) -> None:
    """核对本地部署参数，按需使用 systemd 传入的唯一监听套接字。

    :param respond: 启动模块选定的唯一协议，互联与本机诊断不能相互调用。
    :param description: 当前端点的命令行帮助。
    """
    parser = argparse.ArgumentParser(description=description)
    for key in ("config", "db", "access-db", "shops-db", "socket"):
        parser.add_argument(f"--{key}", required=True, type=Path)
    parser.add_argument("--origin", required=True)
    parser.add_argument("--client-uid", required=True, type=int)
    args = parser.parse_args()
    if not all(path.is_absolute() for path in (args.config, args.db, args.access_db, args.shops_db, args.socket)):
        parser.error("请使用绝对路径")
    origin = urlsplit(args.origin)
    if (not origin.hostname or origin.username is not None or args.origin != f"{origin.scheme}://{origin.netloc}"
            or not (origin.scheme == "https" or origin.scheme == "http" and origin.hostname in (
                "127.0.0.1", "localhost", "::1")) or not 0 < args.client_uid < 2**32 - 1):
        parser.error("须使用工作台受信来源和非特权调用方 UID")
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO)
    store = SharingStore(args.config, args.db, args.access_db, args.shops_db, args.origin)
    stop = Event()
    listener: socket.socket | None = None

    def shutdown(signum: int, frame: FrameType | None) -> None:
        """收到终止信号时通知主循环有序回收套接字。

        :param signum: 终止信号。
        :param frame: 当前调用帧，不读取业务数据。
        """
        stop.set()
        # 关闭本进程的监听描述符唤醒阻塞的 accept，已建立的短连接仍可完成。
        if listener is not None:
            listener.close()

    signal.signal(signal.SIGTERM, shutdown)
    signal.signal(signal.SIGINT, shutdown)
    _LOG.info("启动客流只读入口")
    if os.environ.get("LISTEN_PID") == str(os.getpid()):
        if os.environ.get("LISTEN_FDS") != "1":
            parser.error("只接受一个监听端点")
        with closing(socket.socket(fileno=3)) as listener:
            if (listener.family != socket.AF_UNIX or listener.type != socket.SOCK_STREAM
                    or listener.getsockname() != str(args.socket)
                    or not listener.getsockopt(socket.SOL_SOCKET, socket.SO_ACCEPTCONN)):
                parser.error("监听端点与配置不符")
            serve(listener, args.client_uid, store, stop, respond)
    else:
        with bind_local(args.socket, args.client_uid) as listener:
            serve(listener, args.client_uid, store, stop, respond)
    _LOG.info("已停止客流只读入口")


def main() -> None:
    """互联入口仅注册目录与单窗查询。"""
    run_endpoint(answer, __doc__)


if __name__ == "__main__":
    main()
