"""验证 P2-R0 的本地授权与会话边界，不连接真实邮箱。"""

import os
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import MagicMock, patch

from deltachat_rpc_client import Rpc

from interconnect import Account, Node, Provider, credentials, mirror, read_grant, trial


class AuthorizationTest(unittest.TestCase):
    """真实私有文件上的授权读取、格式约束与过期检查。"""

    def test_consume(self) -> None:
        """授权只能读取一次，摘要和对象呈现均不回显登录材料。"""
        with (
            tempfile.TemporaryDirectory() as directory,
            patch("interconnect.credentials.runtime", return_value=Path(directory)),
        ):
            grant = Path(directory) / "plaza-mail.grant"
            grant.write_text("qqtest@qq.com\ntestSecret1\nuser@163.com\ntestSecret2")
            grant.chmod(0o644)
            with self.assertRaises(PermissionError):
                read_grant()
            grant.chmod(0o600)
            data = read_grant()
            self.assertNotIn("testSecret", repr(data))
            self.assertNotIn("@", repr(data))
            self.assertEqual(
                [a.provider for a in data], [Provider.QQ, Provider.NETEASE]
            )
            with self.assertRaises(FileNotFoundError):
                read_grant()
            with self.assertRaises(ValueError):
                trial(2, data)

    def test_reusable_grant(self) -> None:
        """开发授权仅显式选择时可重用，限制目录、文件权限和覆盖。"""
        with (
            tempfile.TemporaryDirectory() as directory,
            patch("interconnect.credentials.Path.home", return_value=Path(directory)),
            patch("interconnect.credentials.runtime", return_value=Path(directory)),
        ):
            accounts = (
                Account(Provider.QQ, "alpha@qq.com", "testSecret1"),
                Account(Provider.NETEASE, "beta@163.com", "testSecret2"),
            )
            credentials.store(accounts, saved=True)
            with self.assertRaises(FileNotFoundError):
                read_grant()
            with self.assertRaises(FileExistsError):
                credentials.store(accounts, saved=True)
            grant = Path(directory) / ".local/state/nfc-agent-plaza/p2-r0/mail.auth"
            self.assertEqual(grant.stat().st_mode & 0o777, 0o600)
            for _ in range(2):
                self.assertEqual(read_grant(saved=True), accounts)
            grant.parent.chmod(0o755)
            with self.assertRaises(PermissionError):
                read_grant(saved=True)

    def test_expired_and_symlink(self) -> None:
        """过期授权回收，拒绝软链接且不读取其目标。"""
        with (
            tempfile.TemporaryDirectory() as directory,
            patch("interconnect.credentials.runtime", return_value=Path(directory)),
        ):
            grant = Path(directory) / "plaza-mail.grant"
            grant.touch(mode=0o600)
            os.utime(grant, (1, 1))
            with self.assertRaises(PermissionError):
                read_grant()
            self.assertFalse(grant.exists())
            grant.symlink_to(__file__)
            with self.assertRaises(OSError):
                read_grant()

    def test_bad_address(self) -> None:
        """地址不能将投递引向第三方，凭据禁止换行。"""
        for address, secret in [
            ("other@example.org", "testSecret1"),
            ("test@qq.com", "testSecret1\nfoo"),
        ]:
            with self.assertRaises(ValueError):
                Account(Provider.QQ, address, secret)


class SignalingTest(unittest.TestCase):
    """对端与本轮协商必须同时成立，不能仅凭发件人或消息编号接受请求。"""

    def test_binding(self) -> None:
        """未授权、超时、错误会话、音视频、重复请求和撤权均被拒绝。"""
        node = Node(Rpc(), 1)
        valid: dict[str, object] = {
            "msg_id": 44,
            "chat_id": 8,
            "place_call_info": "sdp",
            "has_video": False,
        }
        end = time.monotonic() + 10
        with self.assertRaises(PermissionError):
            node.verify(valid, "sdp", end)
        node.chat = 8
        with self.assertRaises(PermissionError):
            node.verify(valid, "sdp", time.monotonic() - 1)
        for key, value in (
            ("msg_id", True),
            ("chat_id", 9),
            ("has_video", True),
            ("place_call_info", "other"),
        ):
            with (
                self.subTest(key=key),
                self.assertRaises((ValueError, PermissionError)),
            ):
                node.verify({**valid, key: value}, "sdp", end)
        self.assertEqual(node.verify(valid, "sdp", end), 44)
        with self.assertRaises(PermissionError):
            node.verify(valid, "sdp", end)
        node.chat = None
        with self.assertRaises(PermissionError):
            node.verify({**valid, "msg_id": 45}, "sdp", end)

    def test_idle_refresh(self) -> None:
        """成功发送后的空闲窗口只刷新一次，禁止干预失败消息的退避重试。"""
        rpc = MagicMock(spec=Rpc)
        rpc.stop_io = MagicMock()
        rpc.start_io = MagicMock()
        node = Node(rpc, 1, inbox=mirror.LocalInbox("alpha", 12345, "temporary"))
        with (
            patch("interconnect.core.time.monotonic") as clock,
            patch("interconnect.core.report"),
        ):
            clock.return_value = 0.0
            node.observe({"kind": "SmtpMessageSent"})
            node.observe({"kind": "Info", "msg": "SMTP has no messages to retry"})
            clock.return_value = 19.5
            node.refresh_idle_transport()
            rpc.stop_io.assert_not_called()
            clock.return_value = 21.0
            node.refresh_idle_transport()
            node.refresh_idle_transport()
            node.observe({"kind": "SmtpMessageSent"})
            node.observe({"kind": "Info", "msg": "SMTP has messages to retry"})
            clock.return_value = 50.0
            node.refresh_idle_transport()
            rpc.stop_io.assert_called_once_with(1)
            rpc.start_io.assert_called_once_with(1)

    def test_answer(self) -> None:
        """本轮应答必须对应原发起引用，重复应答不能再次启用。"""
        node = Node(Rpc(), 1, chat=12)
        event: dict[str, object] = {
            "chat_id": 12,
            "msg_id": 50,
            "accept_call_info": "answer",
        }
        end = time.monotonic() + 10
        with self.assertRaises(PermissionError):
            node.verify(event, "answer", end, 49)
        self.assertEqual(node.verify(event, "answer", end, 50), 50)
        with self.assertRaises(PermissionError):
            node.verify(event, "answer", end, 50)
