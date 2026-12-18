"""只读兼容试验。将指定对端本轮新到的加密邮件原样投递到临时本地 IMAP。

使用 GreenMail 的内存 INBOX 为 Core 提供正常 UID 和 IDLE。服务仅监听回环，
不启动 SMTP。公网 SMTP 仍由 Core 经独立 TLS 凭据直投，不允许转发第三方来信。
"""

import hashlib
import imaplib
import os
import secrets
import shutil
import socket
import subprocess
import threading
import time
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from imapclient import IMAPClient

from .credentials import Account
from .receive import Receiver
from .status import StepFailure, report


@dataclass(frozen=True)
class LocalInbox:
    """一次性本机收件箱，密码独立随机生成，绝不复用服务商授权码。"""

    user: str
    port: int
    password: str = field(repr=False)

    stop: threading.Event = field(default_factory=threading.Event, repr=False)
    failed: threading.Event = field(default_factory=threading.Event, repr=False)
    copied: list[int] = field(default_factory=list, repr=False)

    def client(self) -> IMAPClient:
        """打开本机写入端。

        :return: 已认证的 IMAP 连接。
        """
        client = IMAPClient("127.0.0.1", self.port, ssl=False, timeout=8)
        try:
            client.login(self.user, self.password)
        except (OSError, RuntimeError, imaplib.IMAP4.error):
            client.shutdown()
            raise
        return client


@contextmanager
def inboxes(root: Path) -> Iterator[tuple[LocalInbox, LocalInbox]]:
    """启动只驻留于本轮的两份内存邮箱，使用固定版本并确认不是其他进程的端口。

    :param root: 当次私有临时目录。
    :yield: 两个本机邮箱。
    """
    jar = Path(os.environ.get("GREENMAIL_JAR", ""))
    java = os.environ.get("JAVA_BIN") or shutil.which("java")
    if (
        not java
        or not jar.is_file()
        or hashlib.sha256(jar.read_bytes()).hexdigest()
        != "8f019f365616fd530a0ca68460a29bd65df646301f89ac4b762981813f0d1387"
    ):
        raise RuntimeError("需要 Java 和受信的 GreenMail 2.1.18")
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    accounts = (
        LocalInbox("alpha", port, secrets.token_hex(24)),
        LocalInbox("beta", port, secrets.token_hex(24)),
    )
    options = root / "local.args"
    users = ",".join(f"{box.user}:{box.password}@local.test" for box in accounts)
    options.write_text(f"-Dgreenmail.users={users}\n")
    command = [
        java,
        "-Xms32m",
        "-Xmx160m",
        f"-Djava.io.tmpdir={root}",
        "-Dgreenmail.imap.hostname=127.0.0.1",
        f"-Dgreenmail.imap.port={port}",
        f"@{options}",
        "-jar",
        str(jar),
    ]
    with subprocess.Popen(
        command,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env={"LANG": "C.UTF-8", "HOME": str(root)},
    ) as server:
        try:
            deadline = time.monotonic() + 12
            while server.poll() is None and time.monotonic() < deadline:
                try:
                    with socket.create_connection(("127.0.0.1", port), 0.5):
                        break
                except OSError:
                    time.sleep(0.1)
            else:
                raise RuntimeError("本地收件箱启动失败")
            options.unlink()
            yield accounts
        finally:
            server.terminate()


def _copy(
    account: Account,
    other: Account,
    local: LocalInbox,
    ready: threading.Event,
) -> None:
    """在各自专用连接上只读同步当前试验邮件，保留原始密文与签名。

    :param account: 外部邮箱。
    :param other: 唯一允许的对端。
    :param local: 对应的回环收件箱。
    :param ready: 已建立只读基线。
    """

    receiver = Receiver(account, other)
    provider = account.provider.value

    def deliver(raw: bytes) -> None:
        """每封信单独打开回环写入连接，避免投递延迟期间闲置的客户端失效。

        :param raw: 已核对来源和类型的原始密文。
        """
        with local.client() as sink:
            sink.append("INBOX", raw)
        local.copied.append(len(raw))
        report("delivered", provider=provider, number=len(local.copied))

    try:
        receiver.read(deliver, ready, local.stop)
    except (imaplib.IMAP4.error, OSError, RuntimeError, TypeError, ValueError) as error:
        local.failed.set()
        # 不透出可能携带地址、服务端响应或正文的原始异常。
        raise StepFailure(
            f"{provider}_{receiver.stage}_{type(error).__name__}"
        ) from None
    finally:
        if not local.stop.is_set():
            local.failed.set()
        report(
            "receiver",
            provider=provider,
            reconnects=receiver.reconnects,
            failed=local.failed.is_set(),
        )


@contextmanager
def mirror(
    root: Path, accounts: tuple[Account, Account] | None
) -> Iterator[tuple[LocalInbox | None, LocalInbox | None]]:
    """仅在兼容试验时开启只读同步。失败时先停止两个线程再释放内存邮箱。

    :param root: 本轮私有临时目录。
    :param accounts: 已授权的两端账号，空值表示直接使用原生收件。
    :yield: 与原始邮箱一一对应的本地接收端点。
    """
    if not accounts:
        yield None, None
        return
    with inboxes(root) as boxes, ThreadPoolExecutor(max_workers=2) as pool:
        ready = threading.Event(), threading.Event()
        pending = [
            pool.submit(_copy, accounts[i], accounts[1 - i], boxes[i], ready[i])
            for i in (0, 1)
        ]
        try:
            deadline = time.monotonic() + 30
            while not all(event.is_set() for event in ready):
                for job in pending:
                    if job.done():
                        job.result()
                        raise StepFailure("receiver_stopped")
                if time.monotonic() > deadline:
                    raise TimeoutError("收件基线超时")
                time.sleep(0.1)
            yield boxes
        finally:
            for box in boxes:
                box.stop.set()
            for job in pending:
                job.result()
