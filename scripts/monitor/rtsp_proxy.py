"""WSL 宿主机使用的回环 RTSP 转发，只把本机端口连接到已授权的局域网出口。"""

from __future__ import annotations

import argparse
import os
import signal
import socket
import threading
from ipaddress import IPv4Address

from .capture.network import private_ip
from .ports import port as checked_port


def _pipe(source: socket.socket, target: socket.socket) -> None:
    """单向转发字节流，任一端关闭即释放两端套接字。"""
    try:
        while data := source.recv(65536):
            target.sendall(data)
    except OSError:
        pass
    finally:
        for item in (source, target):
            try:
                item.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            item.close()


def _serve(client: socket.socket, host: str, port: int) -> None:
    """为每个读者建立独立上游连接，RTSP/TCP 不需要理解协议内容。"""
    try:
        upstream = socket.create_connection((host, port), timeout=4)
    except OSError:
        client.close()
        return
    threading.Thread(target=_pipe, args=(client, upstream), daemon=True).start()
    threading.Thread(target=_pipe, args=(upstream, client), daemon=True).start()


def main() -> None:
    """监听回环端口并转发到主机指定的局域网 RTSP 地址。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--listen")
    parser.add_argument("--target", default=os.getenv("PLAZA_LAN_ADDRESS", ""))
    args = parser.parse_args()
    if not args.target or ":" not in args.target:
        raise SystemExit("需要 PLAZA_LAN_ADDRESS，例如 192.168.50.20:8554")
    host, port_text = args.target.rsplit(":", 1)
    if not private_ip(IPv4Address(host)):
        raise SystemExit("转发目标必须是门店私网地址")
    port = checked_port(int(port_text), "lanRtsp.port")
    listen_host, listen_port_text = (args.listen or f"127.0.0.1:{port}").rsplit(":", 1)
    if listen_host != "127.0.0.1":
        raise SystemExit("只允许回环监听")
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    server.bind((listen_host, checked_port(int(listen_port_text), "listen")))
    server.listen(32)
    stop = threading.Event()

    def on_signal(*_: object) -> None:
        """收到容器停止信号后关闭监听，退出主循环。"""
        stop.set()
        try:
            server.close()
        except OSError:
            pass

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, on_signal)
    while not stop.is_set():
        try:
            client, _ = server.accept()
        except OSError:
            break
        threading.Thread(target=_serve, args=(client, host, port), daemon=True).start()


if __name__ == "__main__":
    main()
