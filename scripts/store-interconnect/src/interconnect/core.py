"""Chatmail 2.71.0 原生 RPC 适配层。

每端只有一个专用邮箱和独立临时资料目录。SecureJoin 及邮件传递由 Core 管理；
操作员授权范围只包含当次启动的两端，按本机 chat_id 和本轮 SDP 精确匹配。
"""

import queue
import sys
import time
from collections import Counter
from collections.abc import Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path

from deltachat_rpc_client import JsonRpcError, Rpc

from .credentials import Account
from .mirror import LocalInbox
from .status import StepFailure, report

type Event = dict[str, object]


def _positive(value: object) -> int:
    """拒绝特殊值和布尔类型伪装成本地消息或聊天引用。

    :param value: 来自 Core 的标识字段。
    :return: 有效本地引用。
    """
    if type(value) is not int or value <= 0:
        raise ValueError("无效的本地引用")
    return value


def _settings(
    label: str, account: Account | None, inbox: LocalInbox | None
) -> dict[str, object]:
    """构建确定的收发参数，禁止从邀请中传入服务器、代理或证书豁免。

    :param label: 固定实验端名。
    :param inbox: 真实账号的内存收件箱，Core 只能连接回环 IMAP。
    :param account: 未提供真实账号时仅允许模拟邮箱。
    :return: 供 add_or_update_transport 使用的敏感参数，不可记录。
    """
    if account is None and inbox is None:
        user, secret = {"a": ("alpha", "exampleA"), "b": ("beta", "exampleB")}[label]
        return {
            "addr": f"{user}@local.test",
            "password": secret,
            "imapServer": "127.0.0.1",
            "imapPort": 4143,
            "imapSecurity": "plain",
            "imapUser": user,
            "smtpServer": "127.0.0.1",
            "smtpPort": 3025,
            "smtpSecurity": "plain",
            "smtpUser": user,
        }
    if account is None or inbox is None:
        raise PermissionError("真实邮箱必须使用只读适配器")
    return {
        "addr": account.address,
        "password": inbox.password,
        "imapServer": "127.0.0.1",
        "imapPort": inbox.port,
        "imapSecurity": "plain",
        "imapUser": inbox.user,
        "smtpServer": account.provider.smtp_host,
        "smtpPort": account.provider.smtp_port,
        "smtpSecurity": "ssl",
        "smtpUser": account.address,
        "smtpPassword": account.secret,
        "certificateChecks": "strict",
    }


@dataclass
class Node:
    """一端的调用上下文，授权只在本次进程和测试窗口内有效。"""

    rpc: Rpc = field(repr=False)
    account_id: int
    chat: int | None = None
    seen: set[int] = field(default_factory=set)

    inbox: LocalInbox | None = field(default=None, repr=False)
    polling: bool = False
    counts: Counter[str] = field(default_factory=Counter)
    last_sent: float | None = None

    def refresh_idle_transport(self) -> None:
        """在受控试验中提前释放可能失效的外部 SMTP 会话，保留 Core 账号和消息队列。

        每次成功提交后最多执行一次。只在等待空档或开始新呼叫前执行，
        不对错误、未确认的发送或正在退避的任务主动重试。
        """
        self.check()
        if (
            self.inbox is None
            or self.last_sent is None
            or time.monotonic() - self.last_sent < 20
        ):
            return
        self.last_sent = None
        self.rpc.stop_io(self.account_id)
        self.rpc.start_io(self.account_id)
        self.counts["idle_refresh"] += 1
        report("idle_refresh", node=self.inbox.user)

    def check(self) -> None:
        """读端中断后阻止继续等待、配对和发起新请求。"""
        if self.inbox and self.inbox.failed.is_set():
            raise StepFailure("receiver_stopped")

    def observe(self, event: Event) -> None:
        """仅按固定类别统计收发阶段，禁止输出或留存原始服务端事件。

        :param event: 来自本机原生客户端的事件。
        """
        kind = event.get("kind")
        if isinstance(kind, str) and kind in {
            "ImapConnected",
            "SmtpMessageSent",
            "SmtpConnected",
            "MsgFailed",
            "IncomingMsgBunch",
            "ImapMessageDeleted",
            "IncomingCall",
            "OutgoingCallAccepted",
            "SecurejoinInviterProgress",
            "SecurejoinJoinerProgress",
            "Error",
            "Warning",
        }:
            self.counts[kind] += 1
            if kind == "SmtpMessageSent" and self.inbox:
                self.last_sent = time.monotonic()
                report("smtp_sent", node=self.inbox.user, number=self.counts[kind])
        if kind in {"Warning", "Error", "Info"}:
            msg = str(event.get("msg", "")).lower()
            if (
                "failed to send" in msg
                or "smtp has messages to retry" in msg
                or "rate limited" in msg
            ):
                self.last_sent = None
            for fact in (
                "imap-fake-idleing",
                "idle entering wait-on-remote",
                "failed to send",
                "smtp has messages to retry",
                "rate limited",
                "transient",
                "permanent",
                "broken pipe",
                "connection reset",
                "unexpected eof",
                "timedout",
                "connection closed",
                "unsafe login",
                "spam",
                "rejected",
                "certificate",
                "timed out",
                "failed to login",
                "smtp error",
                "imap error",
                "failed to decrypt",
            ):
                if fact in msg:
                    self.counts[fact] += 1

    def summary(self) -> dict[str, int]:
        """试验结束后收集未读事件，只输出固定分类的计数。

        :return: 供区分登录、提交、收件和握手失败的计数。
        """
        events = self.rpc.get_queue(self.account_id)
        for _ in range(2048):
            try:
                self.observe(events.get_nowait())
            except queue.Empty:
                break
        return dict(self.counts)

    def wait(self, kind: str, deadline: float, *, progress: bool = False) -> Event:
        """只接收目标事件。所有无关通知共享原始截止时间。

        :param kind: Core 事件名。
        :param deadline: 单调时钟绝对截止时间。
        :param progress: 配对必须等待 Core 终态。
        :return: 供调用方进行身份及会话检查的本地事件。
        """
        events = self.rpc.get_queue(self.account_id)
        # 仅在用户已触发的一次协商中唤醒 Core，保留它自己的 UID 同步和重试队列。
        intervals = iter((4, 12, 30) if self.polling else ())
        wake = min(deadline, time.monotonic() + next(intervals, float("inf")))
        while time.monotonic() < deadline:
            try:
                self.check()
                event: Event = events.get(
                    timeout=min(0.5, max(0.0, wake - time.monotonic()))
                )
            except queue.Empty:
                if time.monotonic() >= deadline:
                    break
                self.refresh_idle_transport()
                if not self.polling or time.monotonic() < wake:
                    continue
                self.rpc.stop_io(self.account_id)
                self.rpc.start_io(self.account_id)
                self.counts["refresh"] += 1
                wake = min(deadline, time.monotonic() + next(intervals, float("inf")))
                continue
            self.observe(event)
            if event.get("kind") != kind:
                continue
            if not progress or event.get("progress") == 1000:
                return event
        raise StepFailure(kind)

    def require_chat(self) -> int:
        """对授权尚未成立或已经清除的节点拒绝投递和接听。

        :return: 经过 SecureJoin 与双方成员检查的单聊引用。
        """
        self.check()
        if self.chat is None:
            raise PermissionError("未配对或已撤销")
        return self.chat

    def verify(
        self, event: Event, sdp: str, deadline: float, sent: int | None = None
    ) -> int:
        """回环试验只能接听另一个已批准进程刚发出的原始 SDP。

        :param event: 本地 Core 的呼叫事件。
        :param sdp: 本轮由隔离端点产生、通过加密信道发送的原件。
        :param deadline: 本轮截止时间，过期不得继续投递。
        :param sent: 验证应答时传入发起方本地呼叫引用。
        :return: 经验证且未消费的本地呼叫引用。
        """
        key = "place_call_info" if sent is None else "accept_call_info"
        ref = _positive(event.get("msg_id"))
        if (
            _positive(event.get("chat_id")) != self.require_chat()
            or ref in self.seen
            or (sent is not None and sent != ref)
            or event.get(key) != sdp
            or (sent is None and event.get("has_video") is not False)
            or time.monotonic() >= deadline
        ):
            raise PermissionError("拒绝过期、错误或重复的协商")
        self.seen.add(ref)
        return ref


@contextmanager
def connect(
    root: Path,
    label: str,
    account: Account | None,
    *,
    inbox: LocalInbox | None = None,
    simulate_polling: bool = False,
) -> Iterator[Node]:
    """启动单一受限传输，退出后关闭独立 RPC 进程及其网络会话。

    :param root: 调用者管理的私有临时目录。
    :param label: 实验端名。
    :param account: 本次授权，隔离实验时为空。
    :param inbox: 仅本地访问的 IMAP 镜像。
    :param simulate_polling: 仅模拟账号允许强制关闭 IDLE 进行降级验证。
    :yield: 尚无业务权限的节点。
    """
    binary = Path(sys.executable).with_name("deltachat-rpc-server")
    directory = root / label
    directory.mkdir(mode=0o700)
    with Rpc(
        str(directory),
        str(binary),
        env={"HOME": str(directory), "TMPDIR": str(directory), "LANG": "C.UTF-8"},
    ) as rpc:
        ident = _positive(rpc.add_account())
        settings = _settings(label, account, inbox)
        rpc.batch_set_config(
            ident,
            {"autorelay": "0", "mdns_enabled": "0", "bcc_self": "0", "sync_msgs": "0"},
        )
        try:
            rpc.add_or_update_transport(ident, settings)
        except JsonRpcError as error:
            # 服务器原文可能含账号，分类后抛弃原始响应。
            detail = str(error).lower()
            reason = next(
                (
                    x
                    for x in (
                        "certificate",
                        "unsafe login",
                        "timeout",
                        "authentication",
                        "imap",
                        "smtp",
                    )
                    if x in detail
                ),
                "transport",
            )
            raise StepFailure(f"{label}_{reason}") from None
        if (
            rpc.get_config(ident, "autorelay") == "1"
            or len(rpc.list_transports(ident)) != 1
        ):
            raise PermissionError("不允许自动扩展邮箱服务")
        if account is not None:
            (configured,) = rpc.list_transports(ident)
            checked = (
                "imapServer",
                "imapUser",
                "imapPort",
                "imapSecurity",
                "smtpServer",
                "smtpPort",
                "smtpSecurity",
                "smtpUser",
                "certificateChecks",
            )
            if any(configured.get(key) != settings[key] for key in checked):
                raise StepFailure("transport_mismatch")
        if simulate_polling:
            if account is not None:
                raise ValueError("只能对模拟账号关闭 IDLE")
            rpc.set_config(ident, "disable_idle", "1")
        rpc.start_io(ident)
        node = Node(rpc, ident, polling=simulate_polling, inbox=inbox)
        try:
            yield node
        finally:
            node.chat = None
            rpc.stop_io(ident)


def pair(inviter: Node, joiner: Node, deadline: float) -> None:
    """在操作员已选的两个进程间直接传递一次原生邀请，要求双方完成核验。

    :param inviter: 被访问端。
    :param joiner: 主动访问端。
    :param deadline: 两端共用的截止时间。
    """
    if inviter.chat is not None or joiner.chat is not None or inviter is joiner:
        raise PermissionError("禁止重复绑定")
    inviter.check()
    joiner.check()
    qr = inviter.rpc.get_chat_securejoin_qr_code(inviter.account_id, None)
    joined = _positive(joiner.rpc.secure_join(joiner.account_id, qr))
    with ThreadPoolExecutor(max_workers=2) as pool:
        initiating = pool.submit(
            inviter.wait, "SecurejoinInviterProgress", deadline, progress=True
        )
        joining = pool.submit(
            joiner.wait, "SecurejoinJoinerProgress", deadline, progress=True
        )
        first, second = initiating.result(), joining.result()
    invited = _positive(first.get("chatId"))
    for node, chat, event in ((inviter, invited, first), (joiner, joined, second)):
        contacts = node.rpc.get_chat_contacts(node.account_id, chat)
        if contacts != [_positive(event.get("contactId"))]:
            raise PermissionError("仅允许双向验证成功的单聊")
    inviter.chat, joiner.chat = invited, joined
