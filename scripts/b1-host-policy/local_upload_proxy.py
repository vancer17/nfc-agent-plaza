"""以本机 Unix 套接字接收 B1 快照，并按连接调用 SSH 投递到远端 Host。"""

from __future__ import annotations

import argparse
import json
import os
import signal
import socket
import subprocess
import threading
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import yaml


@dataclass(frozen=True, slots=True)
class Listener:
    """一个快照套接字及其远端接收命令。"""

    path: Path
    destination: str
    identity: Path
    known_hosts: Path
    remote_user: str
    receiver: str
    database: str
    scope: str
    datasource_id: str
    extra_args: tuple[str, ...]


def load_config(path: Path) -> tuple[Listener, ...]:
    """读取并校验监听配置，拒绝把凭据写入 YAML。"""
    raw = yaml.safe_load(path.read_text(encoding="utf-8")) or {}
    entries = raw.get("sockets") if isinstance(raw, dict) else None
    if not isinstance(entries, dict) or not entries:
        raise ValueError("sockets 必须是非空对象")
    result = []
    seen = set()
    for name, item in entries.items():
        if not isinstance(item, dict) or not all(isinstance(item.get(key), str) for key in (
            "path", "destination", "remoteUser", "receiver", "database", "scope", "datasourceId"
        )):
            raise ValueError(f"{name} 配置不完整")
        target = Path(item["path"])
        if not target.is_absolute() or target in seen:
            raise ValueError("套接字必须为唯一绝对路径")
        seen.add(target)
        extra = item.get("args") or []
        if not isinstance(extra, list) or any(not isinstance(arg, str) for arg in extra):
            raise ValueError("args 必须是字符串列表")
        result.append(
            Listener(
                path=target,
                destination=item["destination"],
                identity=Path(item.get("identity") or "/run/secrets/b1-tunnel-identity"),
                known_hosts=Path(item.get("knownHosts") or "/run/secrets/b1-known-hosts"),
                remote_user=item["remoteUser"],
                receiver=item["receiver"],
                database=item["database"],
                scope=item["scope"],
                datasource_id=item["datasourceId"],
                extra_args=tuple(extra),
            )
        )
    return tuple(result)


def _forward(connection: socket.socket, listener: Listener) -> None:
    """处理一个快照连接；远端标准输出原样回传，错误细节不写回客户端。"""
    command = [
        "ssh",
        "-F",
        "/dev/null",
        "-o",
        f"UserKnownHostsFile={listener.known_hosts}",
        "-o",
        "StrictHostKeyChecking=yes",
        "-o",
        "IdentitiesOnly=yes",
        "-o",
        "ExitOnForwardFailure=yes",
        "-o",
        "BatchMode=yes",
        "-o",
        "ServerAliveInterval=12",
        "-o",
        "ServerAliveCountMax=3",
        "-o",
        "ConnectTimeout=6",
        "-i",
        str(listener.identity),
        "-T",
        listener.destination,
        "sudo",
        "-n",
        "-u",
        listener.remote_user,
        "python3",
        listener.receiver,
        listener.database,
        listener.scope,
        listener.datasource_id,
        *listener.extra_args,
    ]
    process = subprocess.Popen(
        command,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
        env={"PATH": os.environ.get("PATH", "/usr/bin:/bin"), "HOME": os.environ.get("HOME", "/home/plaza")},
    )
    try:
        assert process.stdin and process.stdout
        while data := connection.recv(65536):
            process.stdin.write(data)
        process.stdin.close()
        while data := process.stdout.read(65536):
            connection.sendall(data)
        if process.wait(timeout=28) != 0:
            connection.sendall(b"ERROR\n")
    except (OSError, subprocess.TimeoutExpired):
        process.kill()
        process.wait()
    finally:
        connection.close()


def serve(listeners: tuple[Listener, ...], stopped: threading.Event) -> None:
    """监听所有快照套接字，并按名称保留严格权限和有限并发。"""
    servers = []
    slots = threading.BoundedSemaphore(4)
    for listener in listeners:
        listener.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if listener.path.exists():
            if not listener.path.is_socket():
                raise ValueError("快照路径已存在且不是套接字")
            listener.path.unlink()
        server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        server.bind(str(listener.path))
        os.chmod(listener.path, 0o600)
        server.listen(8)
        server.settimeout(0.5)
        servers.append((server, listener))

    def accept(server: socket.socket, listener: Listener) -> None:
        """接受连接并在并发额度内创建工作线程。"""
        connection, _ = server.accept()
        if not slots.acquire(blocking=False):
            connection.close()
            return

        def run() -> None:
            try:
                _forward(connection, listener)
            finally:
                slots.release()

        threading.Thread(target=run, daemon=True).start()

    try:
        while not stopped.is_set():
            for server, listener in servers:
                try:
                    accept(server, listener)
                except TimeoutError:
                    continue
                except OSError:
                    if stopped.is_set():
                        return
                    raise
    finally:
        for server, listener in servers:
            server.close()
            listener.path.unlink(missing_ok=True)


def main() -> None:
    """加载配置并运行 Unix 套接字快照代理。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    stopped = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stopped.set())
    serve(load_config(args.config), stopped)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, yaml.YAMLError) as error:
        print("B1 快照代理启动失败：" + type(error).__name__)
        raise SystemExit(1) from None
