"""P2-R0 只读镜像端到端回归，仅由 isolated.sh 在无出口网络中启动。

第一台 GreenMail 接收测试邮件，第二台作为实际镜像。仅重定向连接端点和沙箱
入口，保留只读同步、双端 SecureJoin、原生呼叫、模拟查询和资源回收的执行路径。
"""

import hashlib
import json
import logging
import os
import socket
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from types import TracebackType
from unittest.mock import patch

from imapclient import IMAPClient

from interconnect import Account, Node, Provider, call_once, core, mirror, trial

# 脚本执行时默认搜索路径只含 tests 和 src，复用现有模拟服务就绪检查。
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from lab_proxy import IMAP, SMTP, wait_ready

_settings = core._settings


def configure(
    label: str, account: Account | None, inbox: mirror.LocalInbox | None
) -> dict[str, object]:
    """仅重定向 SMTP 到模拟服务，保留镜像收件和账户参数校验。

    :param label: 节点名称。
    :param account: 生成的模拟账号。
    :param inbox: 本轮镜像。
    :return: 仅使用本机服务的传输参数。
    """
    settings = _settings(label, account, inbox)
    settings.update(smtpServer=SMTP[0], smtpPort=SMTP[1], smtpSecurity="plain")
    return settings


class PollClient(IMAPClient):
    """模拟一端没有 IDLE 的情况，其余命令仍由真实 IMAP 客户端执行。"""

    def has_capability(self, capability: str) -> bool:
        """按能力名模拟轮询端的服务声明。

        :param capability: 查询的 IMAP 能力。
        :return: 除 IDLE 外的服务器原始能力。
        """
        query: Callable[[str], object] = super().has_capability
        return capability != "IDLE" and bool(query(capability))


def client(host: str, port: int, **options: object) -> IMAPClient:
    """在隔离模拟服务中为两个外部收件端分别提供 IDLE 和轮询。

    :param host: 原始接入域名，仅用来选择测试场景。
    :param port: 原始端口，仅用于配置校验。
    :param options: 原始连接选项。
    :return: 指向回环测试服务的客户端。
    """
    if port != 993 or options.get("use_uid") is not False:
        raise ValueError("外部收件配置异常")
    factory = {
        Provider.QQ.imap_host: IMAPClient,
        Provider.NETEASE.imap_host: PollClient,
    }
    return factory[host](*IMAP, use_uid=False, ssl=False, timeout=8)


def check(java: str, jar: str, mode: str = "quick") -> None:
    """执行单轮受控试验，结束后复核外部收件箱仍保留所有未读消息。

    :param java: Java 可执行文件。
    :param jar: 固定版本的 GreenMail Standalone。
    :param mode: idle-gap 在双端配对后暂停发信，覆盖回环写入连接长时间闲置。
    """
    if mode not in {"quick", "idle-gap"}:
        raise ValueError("未知测试模式")
    if os.geteuid() == 0 or set(dict(socket.if_nameindex()).values()) != {
        "lo",
        "dummy0",
    }:
        raise RuntimeError("只允许在隔离网络中执行")
    if (
        hashlib.sha256(Path(jar).read_bytes()).hexdigest()
        != "8f019f365616fd530a0ca68460a29bd65df646301f89ac4b762981813f0d1387"
    ):
        raise ValueError("GreenMail 校验失败")
    accounts = (
        Account(Provider.QQ, "alpha@qq.com", "exampleA"),
        Account(Provider.NETEASE, "beta@163.com", "exampleB"),
    )
    os.environ.update(JAVA_BIN=java, GREENMAIL_JAR=jar)
    command = [
        java,
        "-Xmx160m",
        f"-Djava.io.tmpdir={os.environ['TMPDIR']}",
        "-Dgreenmail.setup.test.smtp",
        "-Dgreenmail.setup.test.imap",
        "-Dgreenmail.users.login=email",
        "-Dgreenmail.users=alpha:exampleA@qq.com,beta:exampleB@163.com",
        "-jar",
        jar,
    ]
    with subprocess.Popen(
        command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL
    ) as mail:
        try:
            wait_ready(mail)
            with (
                tempfile.TemporaryDirectory() as directory,
                patch("interconnect.trial.runtime", return_value=Path(directory)),
                patch("interconnect.receive.IMAPClient", client),
                patch("interconnect.core._settings", configure),
                patch("interconnect.trial.call_once") as call,
            ):
                # 外层已隔离且已降权，不再嵌套启动第二层特权命名空间。
                def exchange(
                    caller: Node, receiver: Node, live: bool, pause: bool
                ) -> tuple[int, int]:
                    """只在慢速回归用例中等待本地连接的空闲时限过去。

                    :param caller: 呼叫端。
                    :param receiver: 响应端。
                    :param live: 镜像收件模式。
                    :param pause: 暂停收件测试标记。
                    :return: 双向耗时。
                    """
                    if mode == "idle-gap":
                        time.sleep(69)
                    if not live:
                        raise ValueError("未进入镜像收件流程")
                    times = call_once(caller, receiver, False, pause)
                    if mode == "idle-gap" and not all(
                        n.counts["idle_refresh"] for n in (caller, receiver)
                    ):
                        raise RuntimeError("未验证空闲会话自动刷新")
                    return times

                call.side_effect = exchange
                trial(1, accounts)
                call.assert_called_once()
                counts_expected = [
                    len(node.inbox.copied) for node in call.call_args.args[:2]
                ]
                if any(Path(directory).iterdir()):
                    raise RuntimeError("临时收件箱未回收")
            counts: list[int] = []
            for account in accounts:
                with IMAPClient(*IMAP, ssl=False, timeout=8) as mailbox:
                    mailbox.login(account.address, account.secret)
                    count = mailbox.select_folder("INBOX", readonly=True)[b"EXISTS"]
                    if (
                        not count
                        or counts_expected[len(counts)] != count
                        or len(mailbox.search(["UNSEEN"])) != count
                    ):
                        raise RuntimeError("模拟收件箱未读邮件发生变化")
                    counts.append(count)
        finally:
            mail.terminate()
    print(json.dumps({"stage": "mirror_closed", "unseen": counts}))


def report_failure(
    error_type: type[BaseException], error: BaseException, trace: TracebackType | None
) -> None:
    """仅输出故障类型，避免打印邮件协议原文。

    :param error_type: 未处理的异常类型。
    :param error: 异常实例，不解析。
    :param trace: 原始堆栈，不记录。
    """
    print(json.dumps({"stage": "mirror_failure", "error": error_type.__name__}))


if __name__ == "__main__":
    sys.excepthook = report_failure
    logging.disable()
    check(*sys.argv[1:])
