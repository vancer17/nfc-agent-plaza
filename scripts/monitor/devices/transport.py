"""为一次 FFmpeg 拉流固定上游连接。仅中转交错 TCP 视频及只读 RTSP 控制，不允许设备重定向。"""

import secrets
import socket
import ssl
import threading
from contextlib import contextmanager, suppress
from typing import BinaryIO, Iterator
from urllib.parse import urlsplit, urlunsplit

_MAX_HEADER = 16384
_READ = {b"OPTIONS", b"DESCRIBE", b"SETUP", b"PLAY", b"GET_PARAMETER", b"TEARDOWN"}


def _read(stream: BinaryIO, count: int) -> bytes:
    """TCP 包可能分片，只向接收端交付完整的协议单元。"""
    data = stream.read(count)
    if len(data) != count:
        raise EOFError
    return data


def _unit(stream: BinaryIO) -> tuple[bytes, bytes]:
    """区分二进制 RTP/RTCP 和 RTSP 消息，避免按视频内容搜索控制字段。"""
    prefix = _read(stream, 4)
    if prefix[0] == 36:
        return b"", prefix + _read(stream, int.from_bytes(prefix[2:], "big"))
    header = bytearray(prefix)
    size = None
    while len(header) < _MAX_HEADER:
        line = stream.readline(_MAX_HEADER - len(header))
        if not line.endswith(b"\r\n"):
            raise ValueError
        header.extend(line)
        if line == b"\r\n":
            return bytes(header), _read(stream, size or 0)
        field, _, value = line.partition(b":")
        if field.strip().lower() == b"content-length":
            if size is not None or not value.strip().isdigit():
                raise ValueError
            size = int(value)
            if size > 1024 * 1024:
                raise ValueError
    raise ValueError


def _relay(source: socket.socket, destination: socket.socket, ticket: bytes = b"") -> None:
    """客户端只允许拉流命令。服务端 3xx 在交给 libavformat 前直接断开。"""
    try:
        with source.makefile("rb", buffering=65536) as stream:
            while True:
                header, body = _unit(stream)
                if header:
                    method, code, *_ = header.split(b" ", 2)
                    if ticket:
                        if method not in _READ or b"\r\nUser-Agent: " + ticket + b"\r\n" not in header:
                            return
                        header = header.replace(b"User-Agent: " + ticket, b"User-Agent: AgentPlaza")
                    elif method != b"RTSP/1.0" or not code.isdigit() or 300 <= int(code) < 400:
                        return
                destination.sendall(header + body)
    except (OSError, ValueError, EOFError):
        pass
    finally:
        for conn in (source, destination):
            with suppress(OSError):
                conn.shutdown(socket.SHUT_RDWR)


@contextmanager
def pinned(url: str) -> Iterator[tuple[str, str]]:
    """每次只接受一个带随机标识的回环读者。目标取自已核验的设备地址，不从控制消息选择。"""
    parts = urlsplit(url)
    secure = parts.scheme == "rtsps"
    ticket = secrets.token_hex(24)
    credentials, at, _ = parts.netloc.rpartition("@")
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.settimeout(5)
        server.listen(1)
        local = f"127.0.0.1:{server.getsockname()[1]}"

        def serve() -> None:
            """保留 FFmpeg 原生质询鉴权，TLS 只对指定设备地址建立并校验证书。"""
            try:
                client, _ = server.accept()
                server.close()
                with client, socket.create_connection((parts.hostname, parts.port or (322 if secure else 554)), timeout=5) as conn:
                    client.settimeout(None)
                    upstream = ssl.create_default_context().wrap_socket(conn, server_hostname=parts.hostname) if secure else conn
                    with upstream:
                        commands = threading.Thread(target=_relay, args=(client, upstream, ticket.encode()), daemon=True)
                        commands.start()
                        _relay(upstream, client)
                        commands.join(timeout=1)
            except OSError:
                pass

        worker = threading.Thread(target=serve, daemon=True)
        worker.start()
        try:
            yield urlunsplit(parts._replace(scheme="rtsp", netloc=credentials + at + local)), ticket
        finally:
            worker.join(timeout=1)
