"""P2-R0-M0/M1 输入、端点及收件边界。云端行为由实际验收命令另行验证。"""

import csv
import json
import secrets
import ssl
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from plaza_mqtt import Account, Inbox, Route, generate


class BoundaryTests(unittest.TestCase):
    """独立于 Broker 的身份、文件与主题边界。"""

    def setUp(self) -> None:
        """所有文件均在本轮临时目录，账户与标签随机生成。"""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.owner = secrets.token_hex(11)
        self.sender = secrets.token_hex(11)
        self.tag = secrets.token_hex(16)

    def test_import_and_rotation(self) -> None:
        """三账户独立，轮换仅变更一个密码，已有批次不能被覆盖。"""
        batch = self.root / "pool.csv"
        generate(batch)
        with batch.open(newline="") as stream:
            accounts = [Account(**item) for item in csv.DictReader(stream)]
        self.assertEqual(batch.stat().st_mode & 0o777, 0o600)
        self.assertEqual(len(accounts), 3)
        self.assertEqual(len({item.username for item in accounts}), 3)
        self.assertEqual(len({item.password for item in accounts}), 3)
        with self.assertRaises(FileExistsError):
            generate(batch)
        path = self.root / "rotate.csv"
        generate(path, accounts[2])
        with path.open(newline="") as stream:
            (rotated,) = [Account(**item) for item in csv.DictReader(stream)]
        self.assertEqual(rotated.username, accounts[2].username)
        self.assertNotEqual(rotated.password, accounts[2].password)
        self.assertNotIn(rotated.password, repr(rotated))
        self.assertNotIn(rotated.username, repr(rotated))

    def test_input_is_private_and_bounded(self) -> None:
        """拒绝其他用户可读、符号链接、硬链接、超长输入和不安全的账户层级。"""
        path = self.root / "account.json"
        original = {"username": self.owner, "password": secrets.token_hex(16)}
        path.write_text(json.dumps(original))
        path.chmod(0o640)
        with self.assertRaises(PermissionError):
            Account.read(path)
        path.chmod(0o600)
        self.assertEqual(Account.read(path).username, self.owner)
        link = self.root / "link"
        link.symlink_to(path)
        with self.assertRaises(OSError):
            Account.read(link)
        link.unlink()
        link.hardlink_to(path)
        with self.assertRaises(PermissionError):
            Account.read(path)
        link.unlink()
        path.write_text(" " * 1025)
        with self.assertRaises(ValueError):
            Account.read(path)
        for edge in ("+", "#", "/", "$", " ", "\n"):
            path.write_text(
                json.dumps({**original, "username": self.owner[:-1] + edge})
            )
            with self.assertRaises(ValueError):
                Account.read(path)

    def test_only_registered_route(self) -> None:
        """拒绝未登记或过期的路由，包含相似主题、错误方向、保留位和空层。"""
        inbox = Inbox(self.owner, frozenset({(self.sender, self.tag)}))
        topic = f"plaza/v1/{self.sender}/{self.owner}/{self.tag}"
        self.assertTrue(inbox.accepts(topic, retained=False))
        self.assertFalse(inbox.accepts(topic, retained=True))
        for bad in (
            topic + "/",
            topic + "/suffix",
            topic.replace(self.tag, ""),
            topic.replace(self.tag, secrets.token_hex(16)),
            topic.replace(self.sender, self.owner),
            topic.replace(self.owner, self.sender),
            topic.replace("v1", "v2"),
            f"$share/group/{topic}",
            f"$queue/{topic}",
        ):
            self.assertFalse(inbox.accepts(bad, retained=False))
        self.assertFalse(Inbox(self.owner, frozenset()).accepts(topic, retained=False))

    def test_trusted_deployment(self) -> None:
        """离线运行不读部署文件，云端目标必须固定且不能传入额外参数。"""
        name = "example.ala.cn-hangzhou.emqxsl.cn"
        with patch.object(Path, "read_text", side_effect=FileNotFoundError):
            self.assertEqual(Route(Path(), local=True).host, "localhost")
            with self.assertRaises(FileNotFoundError):
                _ = Route(Path()).host
        route = Route(Path())
        with patch.object(Path, "read_text", return_value=name + "\n"):
            self.assertEqual(route.host, name)
        for bad in (
            "",
            name + " -x",
            "127.0.0.1",
            name + ".example",
            "mqtts://" + name,
        ):
            with patch.object(Path, "read_text", return_value=bad):
                self.assertEqual(route.host, name)
                with self.assertRaises(ValueError):
                    _ = Route(Path()).host

    @patch.object(Path, "read_text", return_value="example.ala.cn-hangzhou.emqxsl.cn")
    def test_tls_tunnel_preserves_hostname(self, _reader: object) -> None:
        """TCP 回环转接不能关闭 TLS 主机校验，也不能替换目标 SNI。

        :param _reader: 只提供合成的测试域名。
        """
        ca = ssl.get_default_verify_paths().cafile
        if not ca:
            self.skipTest("本机无系统证书文件")
        for wss in (False, True):
            direct = Route(Path(ca), wss)
            usb = Route(Path(ca), wss, via=10555)
            self.assertEqual((direct.host, direct.port), (usb.host, usb.port))
            context = usb.context()
            self.assertTrue(context.check_hostname)
            self.assertEqual(context.verify_mode, ssl.CERT_REQUIRED)
            self.assertGreaterEqual(context.minimum_version, ssl.TLSVersion.TLSv1_2)
