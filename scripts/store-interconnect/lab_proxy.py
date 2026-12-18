"""P2-R0 离线集成实验的 IMAP 观测入口，由 lab.sh 在无公网的命名空间调用。

仅对模拟邮箱转发明文协议，用客户端发出的带标签 IDLE 命令计数验证真实监听。
不解析或记录登录、邮件内容和 SDP，不依赖 Core 内部可能由轮询触发的空闲事件。
"""

import os
import re
import select
import socket
import subprocess
import sys
import threading
import time
from queue import SimpleQueue
from socketserver import BaseRequestHandler, ThreadingTCPServer

LOOPBACK = "127.0.0.1"
IMAP = (LOOPBACK, 3143)
SMTP = (LOOPBACK, 3025)


class IdleTap(BaseRequestHandler):
    """本机测试代理，分别记录进入过 IDLE 的连接，防止重复指令被算作两个端点。"""

    sessions: SimpleQueue[None] = SimpleQueue()

    def handle(self) -> None:
        """双向转发单条 TCP 流，只保留拆包时识别短命令所需的有界尾部。"""
        client: socket.socket = self.request
        counted = False
        tail = b""
        try:
            with socket.create_connection(IMAP) as backend:
                peers = {client: backend, backend: client}
                while True:
                    ready, _, _ = select.select(list(peers), [], [])
                    for peer in ready:
                        data = peer.recv(65536)
                        if not data:
                            return
                        if peer is client and not counted:
                            *lines, tail = (tail + data).split(b"\r\n")
                            tail = tail[-128:]
                            if any(
                                re.fullmatch(rb"\S{1,64} IDLE", line, re.IGNORECASE)
                                for line in lines
                            ):
                                self.sessions.put(None)
                                counted = True
                                tail = b""
                        peers[peer].sendall(data)
        except ConnectionError:
            # 客户端暂停收件或重连时可以主动复位连接，业务可用性由联调命令判定。
            return


def wait_ready(mail: subprocess.Popen[bytes]) -> None:
    """等待模拟 SMTP 和 IMAP 同时就绪，启动失败时不执行受测命令。

    :param mail: 当前命名空间的 GreenMail 子进程。
    :raises RuntimeError: 模拟服务提前退出或未在启动时限内接受连接。
    """
    deadline = time.monotonic() + 15
    while mail.poll() is None and time.monotonic() < deadline:
        try:
            with socket.create_connection(IMAP, 1), socket.create_connection(SMTP, 1):
                return
        except OSError:
            time.sleep(0.1)
    raise RuntimeError("GreenMail 未就绪，请检查 Java 和 Standalone JAR")


def run(java: str, jar: str, rounds: str, scenario: str) -> int:
    """启动隔离模拟邮箱并汇总两端协商和真实 IDLE 证据。

    :param java: Java 运行时路径。
    :param jar: GreenMail Standalone 文件。
    :param scenario: 预期为双端 IDLE 或单端轮询。
    :param rounds: 入口校验后的轮次。
    :return: 受测命令的失败码，或按监听验收结果返回零或一。
    """
    if os.geteuid() == 0 or set(dict(socket.if_nameindex()).values()) != {
        "lo",
        "dummy0",
    }:
        raise RuntimeError("请通过 lab.sh 在临时隔离网络中运行")
    server = [
        java,
        "-Xms32m",
        "-Xmx160m",
        f"-Djava.io.tmpdir={os.environ['TMPDIR']}",
        "-Dgreenmail.setup.test.smtp",
        "-Dgreenmail.setup.test.imap",
        "-Dgreenmail.users=alpha:exampleA@local.test,beta:exampleB@local.test",
        "-jar",
        jar,
    ]
    with subprocess.Popen(
        server, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    ) as mail:
        try:
            wait_ready(mail)
            with ThreadingTCPServer((LOOPBACK, 4143), IdleTap) as proxy:
                proxy.daemon_threads = True
                threading.Thread(target=proxy.serve_forever, daemon=True).start()
                try:
                    result = subprocess.run(
                        [
                            sys.executable,
                            "-B",
                            "-m",
                            "interconnect",
                            "lab",
                            "--rounds",
                            rounds,
                            "--scenario",
                            scenario,
                        ],
                        check=False,
                    )
                finally:
                    proxy.shutdown()
                sessions = IdleTap.sessions.qsize()
                print(f"实际进入 IMAP IDLE 的连接数 {sessions}", file=sys.stderr)
                return result.returncode or int(
                    sessions < (1 if scenario == "poll" else 2)
                )
        finally:
            mail.terminate()


if __name__ == "__main__":
    sys.exit(run(*sys.argv[1:]))
