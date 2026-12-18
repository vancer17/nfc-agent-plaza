"""兼容实验的专用邮箱只读收件端。

以 EXAMINE 取得序号水位，不依赖 UIDNEXT，也不按稀疏 UID 范围搜索。
仅将当前授权之后新增、地址及加密类型均匹配的邮件交给本机 Core 验证。
"""

from __future__ import annotations

import imaplib
import ssl
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass
from email import policy
from email.errors import HeaderParseError
from email.headerregistry import AddressHeader, BaseHeader, ContentTypeHeader
from email.parser import BytesHeaderParser

from imapclient import IMAPClient

from .credentials import Account

_LIMIT = 128 * 1024
_FIELDS = "HEADER.FIELDS (FROM TO CC BCC CONTENT-TYPE)"


def _fetch(client: IMAPClient, key: int, *fields: str) -> dict[bytes, object]:
    """按当前选定的索引提取唯一响应，空结果或序号断层即停止。

    :param client: 仅打开只读 INBOX 的连接。
    :param key: 单个序号，取正文时为已核验的 UID。
    :param fields: 允许读取的字段。
    :return: 指定邮件的响应字段。
    """
    request: Callable[[list[int], list[str]], object] = client.fetch
    records = request([key], list(fields))
    if not isinstance(records, dict):
        raise TypeError("收件响应异常")
    item = records.get(key)
    if not isinstance(item, dict) or len(records) != 1:
        raise ValueError("收件序号失效")
    return item


def _number(value: object) -> int:
    """拒绝缺失或非整数的 IMAP 元数据。

    :param value: 单个服务端计数。
    :return: 非负整数。
    """
    if type(value) is not int or value < 0:
        raise ValueError("收件元数据无效")
    return value


def _wait(client: IMAPClient, stop: threading.Event) -> None:
    """用短 IDLE 等待新通知，定时退出以补查进入 IDLE 前到达的消息。

    :param client: 已支持 IDLE 的连接。
    :param stop: 外层取消事件。
    """
    client.idle()
    try:
        deadline = time.monotonic() + 8
        while not stop.is_set() and time.monotonic() < deadline:
            if client.idle_check(timeout=0.8):
                break
    finally:
        client.idle_done()


@dataclass
class _Watermark:
    """只在本轮内保留已经完成处理的最后序号与 UID，重连时禁止重新取基线。"""

    validity: int
    initial: int
    count: int
    last: int


class Receiver:
    """每个试验账号独立运行的只读连接，所有投递只在本轮内有效。"""

    def __init__(self, account: Account, other: Account) -> None:
        """指定唯一允许的收发关系。

        :param account: 本次授权的接收方。
        :param other: 本次授权的发送方。
        """
        if account.address.casefold() == other.address.casefold():
            raise ValueError("收发双方不能相同")
        self.account = account
        self.other = other
        self.reconnects = 0
        self.stage = "connect"

    def _matches(self, raw: object) -> bool:
        """检查唯一的邮件地址与加密媒体类型，拒绝格式异常的消息。

        :param raw: 候选邮件头或复核用的完整原文。
        :return: 是否可继续交给 Core 处理。
        """
        if not isinstance(raw, bytes) or not 0 < len(raw) <= _LIMIT:
            return False
        try:
            message = BytesHeaderParser(policy=policy.default).parsebytes(raw)
            types = message.get_all("Content-Type", [])
            participants = {name: message.get_all(name, []) for name in ("From", "To")}
        except (
            HeaderParseError,
            AttributeError,
            ValueError,
            IndexError,
            RecursionError,
        ):
            # email.headerregistry 的地址解析为惰性操作，混杂空组与普通地址时也可能失败。
            return False
        if message.defects or "Cc" in message or "Bcc" in message:
            return False
        if (
            len(types) != 1
            or not isinstance(types[0], ContentTypeHeader)
            or not isinstance(types[0], BaseHeader)
            or types[0].defects
            or types[0].content_type != "multipart/encrypted"
            or types[0].params.get("protocol") != "application/pgp-encrypted"
        ):
            return False
        for key, expected in (
            ("From", self.other.address),
            ("To", self.account.address),
        ):
            headers = participants[key]
            if len(headers) != 1 or not isinstance(headers[0], AddressHeader):
                return False
            header = headers[0]
            if (
                not isinstance(header, BaseHeader)
                or header.defects
                or len(header.groups) != 1
            ):
                return False
            # Chatmail Core 的加密信封用空的 hidden-recipients 组隐藏真实收件人。
            # 仅接受该确切形态，最终身份仍由 Core 按本地密钥及 SecureJoin 验证。
            if (
                key == "To"
                and not header.addresses
                and header.groups[0].display_name == "hidden-recipients"
            ):
                continue
            if (
                header.groups[0].display_name is not None
                or len(header.addresses) != 1
                or header.addresses[0].addr_spec.casefold() != expected.casefold()
            ):
                return False
        return True

    def _new(
        self, client: IMAPClient, seq: int, last: int, deliver: Callable[[bytes], None]
    ) -> int:
        """先读新增序号的必要头，仅在匹配时精确读取该 UID 的未读原文。

        :param client: 只读收件连接。
        :param seq: 需检查的新序号。
        :param last: 前一条实际 UID。
        :param deliver: 本机投递回调。
        :return: 当前消息的实际 UID。
        """
        row = _fetch(client, seq, "UID", "RFC822.SIZE", f"BODY.PEEK[{_FIELDS}]")
        uid = _number(row.get(b"UID"))
        if uid <= last:
            raise ValueError("收件 UID 回退或重复")
        if _number(row.get(b"RFC822.SIZE")) > _LIMIT or not self._matches(
            row.get(f"BODY[{_FIELDS}]".encode())
        ):
            return uid
        # 防止两次 FETCH 之间有删除操作而导致同一序号指向其他邮件。
        client.use_uid = True
        try:
            body = _fetch(client, uid, "UID", "BODY.PEEK[]")
        finally:
            client.use_uid = False
        raw = body.get(b"BODY[]")
        if (
            body.get(b"SEQ") != seq
            or not isinstance(raw, bytes)
            or not self._matches(raw)
        ):
            raise ValueError("收件原文复核失败")
        self.stage = "local_append"
        deliver(raw)
        self.stage = "fetch"
        return uid

    def _sync(
        self,
        client: IMAPClient,
        cursor: _Watermark | None,
        deliver: Callable[[bytes], None],
        stop: threading.Event,
    ) -> _Watermark:
        """首次建立基线或从已提交的水位补收，服务端重置后拒绝猜测新位置。

        :param client: 当前会话的连接。
        :param cursor: 最新已交付的序号，首次连接时为空。
        :param deliver: 本机交付回调。
        :param stop: 外层取消事件。
        :return: 已确认交付进度。
        """
        self.stage = "examine"
        examine: Callable[..., dict[bytes, object]] = client.select_folder
        folder = examine("INBOX", readonly=True)
        total = _number(folder.get(b"EXISTS"))
        validity = _number(folder.get(b"UIDVALIDITY"))
        if not validity:
            raise ValueError("收件 UIDVALIDITY 无效")
        self.stage = "watermark"
        if cursor is None:
            last = _number(_fetch(client, total, "UID").get(b"UID")) if total else 0
            if total and not last:
                raise ValueError("收件 UID 无效")
            return _Watermark(validity, total, total, last)
        if (
            total < cursor.count
            or total - cursor.initial > 20
            or validity != cursor.validity
        ):
            raise ValueError("收件箱基线失效")
        if (
            cursor.count
            and _fetch(client, cursor.count, "UID").get(b"UID") != cursor.last
        ):
            raise ValueError("收件序号发生变化")
        self.stage = "fetch"
        while cursor.count < total and not stop.is_set():
            uid = self._new(client, cursor.count + 1, cursor.last, deliver)
            cursor.count += 1
            cursor.last = uid
        return cursor

    def read(
        self,
        deliver: Callable[[bytes], None],
        ready: threading.Event,
        stop: threading.Event,
    ) -> None:
        """授权确认后监听。已认证连接中断时最多恢复一次，沿用原水位和时限。

        :param deliver: 将复核后的新消息交给本机处理。
        :param ready: 初始基线建成事件。
        :param stop: 外层取消事件。
        """
        provider = self.account.provider
        cursor = None
        deadline = time.monotonic() + 300
        while not stop.is_set():
            self.stage = "connect"
            try:
                with IMAPClient(
                    provider.imap_host,
                    provider.imap_port,
                    use_uid=False,
                    ssl=True,
                    ssl_context=ssl.create_default_context(),
                    timeout=10,
                ) as client:
                    if stop.is_set():
                        return
                    self.stage = "login"
                    client.login(self.account.address, self.account.secret)
                    if stop.is_set():
                        return
                    if client.has_capability("ID"):
                        client.id_(
                            {"name": "AI Store Interconnect", "version": "P2-R0"}
                        )
                    idle = client.has_capability("IDLE")
                    cursor = self._sync(client, cursor, deliver, stop)
                    if stop.is_set():
                        return
                    ready.set()
                    while not stop.is_set():
                        if time.monotonic() >= deadline:
                            self.stage = "expired"
                            raise TimeoutError("本轮只读收件已结束")
                        if idle:
                            self.stage = "idle"
                            _wait(client, stop)
                        elif stop.wait(2.5):
                            break
                        if stop.is_set():
                            break
                        self._sync(client, cursor, deliver, stop)
                return
            except (imaplib.IMAP4.abort, OSError) as error:
                # 只有网络读取可安全重试。APPEND 未确认时无法判别本地是否已写入。
                if (
                    cursor is None
                    or isinstance(error, ssl.SSLCertVerificationError)
                    or self.stage not in {"idle", "examine", "watermark", "fetch"}
                ):
                    raise
                if stop.is_set():
                    return
                if self.reconnects or time.monotonic() >= deadline:
                    raise
                self.reconnects += 1
                if stop.wait(1):
                    return
