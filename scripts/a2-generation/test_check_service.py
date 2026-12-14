"""不访问网络，回归代理仅对一类 DNS 记录返回假地址的情况。"""
from pathlib import Path
import runpy
import socket
import unittest
from unittest.mock import patch


check_host = runpy.run_path(str(Path(__file__).with_name("check-service.py")))["check_host"]


class TestCheckHost(unittest.TestCase):
    def test_rejects_urls_before_dns(self):
        with patch.object(socket, "getaddrinfo") as resolve:
            with self.assertRaisesRegex(SystemExit, "^请仅传入域名"):
                check_host("https://example.org/video?signature=example")
            resolve.assert_not_called()

    def test_rejects_entire_answer_before_connecting(self):
        for ips in (("1.1.1.1", "fd00::1"),
                    ("198.18.0.44",), ("::1",), ("127.0.0.1",), ()):
            answers = [(0, 0, 0, "", (ip, 443)) for ip in ips]
            with self.subTest(ips=ips), patch.object(socket, "getaddrinfo", return_value=answers), \
                    patch.object(socket, "create_connection") as dial:
                with self.assertRaisesRegex(SystemExit, "非公网"):
                    check_host("example.org")
                dial.assert_not_called()

    def test_public_ipv4_without_aaaa_is_valid(self):
        answers = [(socket.AF_INET, socket.SOCK_STREAM, 6, "", ("1.1.1.1", 443))]
        with patch.object(socket, "getaddrinfo", return_value=answers), \
                patch.object(socket, "create_connection") as dial, \
                patch("ssl.create_default_context") as tls:
            check_host("example.org")
            dial.assert_called_once_with(("1.1.1.1", 443), timeout=5)
            tls.return_value.wrap_socket.assert_called_once_with(
                dial.return_value.__enter__.return_value, server_hostname="example.org")
