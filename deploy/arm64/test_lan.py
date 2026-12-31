"""Q1 门店入口的离线测试。隔离网卡、Docker 和探测请求，在临时目录核对实际发布的地址。"""

import os
import subprocess
import unittest
from ipaddress import IPv4Interface
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import call, patch

from deploy.arm64 import lan


class AddressTests(unittest.TestCase):
    def test_busybox_output(self) -> None:
        """只使用指定网卡的有效 IPv4，忽略其他网卡和正在失效的租约。"""
        output = (
            "1: docker0 inet 172.17.0.1/16 scope global docker0\n"
            "5: eth0 inet 10.9.0.17/24 scope global deprecated eth0\n"
            "5: eth0    inet 10.9.0.19/23 brd 10.9.1.255 scope global dynamic eth0\n"
        )
        self.assertEqual(lan.parse_address("eth0", 0x1003, True, output), IPv4Interface("10.9.0.19/23"))

    def test_no_unique_private_address(self) -> None:
        """网卡断开、租约未就绪、地址不唯一或网段越出私网时禁止发布。"""
        address = "5: eth0 inet 10.9.0.17/24 scope global eth0"
        for flags, carrier, output in (
            (3, False, address), (2, True, address), (3, True, ""),
            (3, True, address + " tentative"), (3, True, address + " dadfailed"),
            (3, True, address + "\n5: eth0 inet 10.9.0.18/24"),
            (3, True, "5: eth0 inet 192.0.2.6/24"), (3, True, "5: eth0 inet 10.9.0.17/7"),
        ):
            with self.subTest(flags=flags, carrier=carrier, output=output), self.assertRaises(ValueError):
                lan.parse_address("eth0", flags, carrier, output)


class EntryTests(unittest.TestCase):
    def setUp(self) -> None:
        """真实读写临时文件，仅模拟外部依赖。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.origin = Path(temp.name) / "origin"
        self.ip = IPv4Interface("192.168.42.9/24")
        self.new = IPv4Interface("10.8.3.7/23")
        self.enterContext(patch.object(lan, "ORIGIN", self.origin))
        self.enterContext(patch.object(lan, "ROOT", Path(__file__).parent))
        self.detect = self.enterContext(patch.object(lan, "detect", return_value=self.ip))
        self.ready = self.enterContext(patch.object(lan, "ready", return_value=True))
        self.run_compose = self.enterContext(patch.object(lan.subprocess, "run"))

    def test_move_and_change_mask(self) -> None:
        """重检不重启，换 IP 或只换掩码都要重配访客来源限制。"""
        previous = lan.refresh(None)
        self.assertEqual(previous, self.ip)
        self.assertEqual(self.origin.read_text(), "http://192.168.42.9\n")
        self.assertEqual(lan.refresh(previous), previous)
        self.run_compose.assert_called_once()
        for current in (self.new, IPv4Interface("10.8.3.7/24")):
            self.run_compose.reset_mock()
            self.detect.return_value = current
            previous = lan.refresh(previous)
            self.assertEqual(previous, current)
            self.run_compose.assert_called_once()
            args, kwargs = self.run_compose.call_args
            self.assertIn("up", args[0])
            self.assertEqual(args[0][-1], "gateway")
            self.assertEqual(kwargs["env"]["PLAZA_LAN_IP"], str(current.ip))
            self.assertEqual(kwargs["env"]["PLAZA_LAN_CIDR"], str(current.network))
            self.assertEqual(self.origin.read_text(), "http://10.8.3.7\n")

    def test_disconnect_and_recover(self) -> None:
        """进程重启后即使没有内存记录，也不能在断网时保留旧地址。"""
        self.origin.write_text("http://192.168.42.9\n")
        self.detect.side_effect = ValueError("网卡离线")
        self.assertIsNone(lan.refresh(None))
        self.assertFalse(self.origin.exists())
        self.assertIn("stop", self.run_compose.call_args.args[0])
        self.detect.side_effect = None
        self.detect.return_value = self.new
        self.assertEqual(lan.refresh(None), self.new)
        self.assertEqual(self.origin.read_text(), "http://10.8.3.7\n")

    def test_offline_startup(self) -> None:
        """异常退出后旧网关可能仍在运行，即使分享文件已删除也要在启动时核对。"""
        self.detect.side_effect = ValueError("网卡离线")
        self.assertIsNone(lan.refresh(None, startup=True))
        self.assertIsNone(lan.refresh(None))
        self.run_compose.assert_called_once()
        self.assertIn("stop", self.run_compose.call_args.args[0])

    def test_failed_validation(self) -> None:
        """启动失败、就绪探测失败或启动期间换址，都要停下入口并撤回旧分享链接。"""
        for reason in ("启动失败", "探测失败", "再次换址"):
            with self.subTest(reason=reason), patch.object(lan, "compose") as compose:
                self.origin.write_text("http://192.168.42.9\n")
                self.detect.side_effect = [self.new, self.ip if reason == "再次换址" else self.new]
                self.ready.return_value = reason != "探测失败"
                if reason == "启动失败":
                    compose.side_effect = [subprocess.CalledProcessError(1, "docker"), None]
                with self.assertRaises((ValueError, subprocess.CalledProcessError)):
                    lan.refresh(self.ip)
                self.assertFalse(self.origin.exists())
                self.assertEqual(compose.call_args_list, [call(self.new), call(None)])

    def test_publish_atomically(self) -> None:
        """先确认网关就绪，再用同目录完整文件替换，Web 非特权用户也能读取。"""
        self.origin.write_text("http://192.168.42.9\n")
        self.detect.return_value = self.new
        replace = os.replace

        def observe(source: str, target: Path) -> None:
            """在真实替换前核对发布顺序和待发布内容。"""
            self.ready.assert_called_once_with(self.new)
            self.assertEqual(Path(source).parent, self.origin.parent)
            self.assertEqual(target, self.origin)
            self.assertEqual(Path(source).read_text(), "http://10.8.3.7\n")
            self.assertEqual(Path(source).stat().st_mode & 0o777, 0o644)
            replace(source, target)

        with patch.object(lan.os, "replace", side_effect=observe) as publish:
            lan.refresh(self.ip)
            publish.assert_called_once()
        self.assertEqual(list(self.origin.parent.iterdir()), [self.origin])
        self.assertEqual(self.origin.read_text(), "http://10.8.3.7\n")


if __name__ == "__main__":
    unittest.main()
