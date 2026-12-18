"""P2-R0 服务商入口测试。

在标准库的收发边界注入能力与失败响应，验证无凭据探测、摘要脱敏、协议隔离。
不依赖外网或真实账号，实际服务商连通性由操作入口另行检查。
"""

import json
import socket
import ssl
import unittest
from unittest.mock import MagicMock, patch

from interconnect import Provider, probe


class ProviderTests(unittest.TestCase):
    """验证账户边界和预检结果，不推断已登录后的服务能力。"""

    def test_single_address_only(self) -> None:
        """拒绝错误服务商、多收件人及头部注入，异常不得回显原始账号。"""
        self.assertEqual(
            Provider.QQ.validate_address("Store.01@QQ.COM"), "Store.01@qq.com"
        )
        self.assertEqual(
            Provider.NETEASE.validate_address("abc-01@163.com"), "abc-01@163.com"
        )
        for address in (
            "alpha@163.com",
            "alpha@qq.com.example",
            "alpha@@qq.com",
            "alpha@qq.com,other@qq.com",
            "alpha\r\nBcc:other@qq.com",
            "alpha@qq.com\n",
            "alpha..x@qq.com",
            "门店@qq.com",
            "a" * 65 + "@qq.com",
            "@qq.com",
        ):
            with self.subTest(address=address):
                with self.assertRaises(ValueError) as raised:
                    Provider.QQ.validate_address(address)
                self.assertNotIn("alpha", str(raised.exception))

    def test_capabilities_are_prelogin_only(self) -> None:
        """保留登录前缺少 IDLE 的情况，检查严格 TLS 与无登录、无投递行为。"""
        with patch("imaplib.IMAP4_SSL") as receive, patch("smtplib.SMTP_SSL") as submit:
            inbox = receive.return_value.__enter__.return_value
            outbox = submit.return_value.__enter__.return_value
            for client in (inbox, outbox):
                client.sock = MagicMock(spec=ssl.SSLSocket)
                client.sock.version.return_value = "TLSv1.3"
            inbox.capabilities = ("ID", "IMAP4REV1")
            outbox.ehlo.return_value = (250, b"private response")
            outbox.has_extn.return_value = True
            result = probe(Provider.NETEASE)
            self.assertEqual(
                result["imap"],
                {
                    "ok": True,
                    "tls": "TLSv1.3",
                    "idle_advertised": False,
                    "id_advertised": True,
                },
            )
            self.assertEqual(
                result["smtp"], {"ok": True, "tls": "TLSv1.3", "auth_advertised": True}
            )
            self.assertNotIn("private response", json.dumps(result))
            for factory, field in ((receive, "ssl_context"), (submit, "context")):
                options = factory.call_args.kwargs
                self.assertTrue(options[field].check_hostname)
                self.assertEqual(options[field].verify_mode, ssl.CERT_REQUIRED)
                self.assertGreater(options["timeout"], 0)
            inbox.login.assert_not_called()
            inbox.authenticate.assert_not_called()
            outbox.login.assert_not_called()
            outbox.sendmail.assert_not_called()
            outbox.send_message.assert_not_called()

    def test_no_fallback_or_raw_failure_details(self) -> None:
        """证书错误不得降级为明文，收发错误独立归类且不暴露外部响应。"""
        with (
            patch(
                "imaplib.IMAP4_SSL", side_effect=ssl.SSLCertVerificationError("private")
            ),
            patch("smtplib.SMTP_SSL", side_effect=socket.gaierror("private")),
        ):
            result = probe(Provider.QQ)
        self.assertEqual(result["imap"], {"ok": False, "error": "certificate"})
        self.assertEqual(result["smtp"], {"ok": False, "error": "dns"})
        self.assertNotIn("private", json.dumps(result))

    def test_ehlo_rejection_is_not_ready(self) -> None:
        """即使建立连接，EHLO 拒绝也不得报告可用。"""
        with (
            patch("imaplib.IMAP4_SSL", side_effect=TimeoutError()),
            patch("smtplib.SMTP_SSL") as submit,
        ):
            submit.return_value.__enter__.return_value.ehlo.return_value = (
                421,
                b"temporary failure",
            )
            result = probe(Provider.QQ)
        self.assertEqual(result["imap"], {"ok": False, "error": "timeout"})
        self.assertEqual(result["smtp"], {"ok": False, "error": "protocol"})
