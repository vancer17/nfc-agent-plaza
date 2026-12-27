"""检验虚拟设备身份持久化与导出边界，使用临时私有目录和模拟地址。"""

import json
import stat
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import UUID

from scripts.monitor.capture.service import read_private

if sys.platform == "linux":
    from scripts.monitor.onvif import deploy


@unittest.skipUnless(sys.platform == "linux", "需 Linux systemd 部署环境")
class DeployTests(unittest.TestCase):
    """模拟 LAN 出口信息，不读取真实凭据，不与网络设备建立连接。"""

    def setUp(self) -> None:
        """构造仅含两个机位的四路出口，网段校验仍走真实的部署函数。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.directory = self.home / "onvif"
        self.devices = self.directory / "devices.json"
        self.source = self.home / "lan/mediamtx.json"
        self.source.parent.mkdir(mode=0o700)
        self.paths = {
            f"{key}/{codec}": {"source": "rtsp://hidden.local/private-source"}
            for key in ("door", "area")
            for codec in ("h264", "h265")
        }
        self.user = {
            "user": "any",
            "ips": ["192.168.20.22/32"],
            "permissions": [{"action": "read", "path": path} for path in self.paths],
        }
        self.lan = {
            "authInternalUsers": [self.user],
            "paths": self.paths,
            "authMethod": "internal",
            "rtspTransports": ["tcp"],
            "rtspAddress": "192.168.20.1:8554",
        }
        addresses = [
            {
                "addr_info": [
                    {"local": f"192.168.20.{n}", "prefixlen": 24} for n in (1, 2)
                ]
            }
        ]
        mock = patch.object(
            deploy.lan.subprocess, "check_output", return_value=json.dumps(addresses)
        )
        mock.start()
        self.addCleanup(mock.stop)

    def generate(self) -> dict:
        """重新装配一次并且使用运行环境同样的权限校验读回结果。"""
        deploy.lan.save(self.source, json.dumps(self.lan))
        deploy.prepare(self.home)
        return read_private(self.devices)

    def test_identities_and_upgrade(self) -> None:
        """已有带账号的双机位配置切到匿名模式后，不导出旧口令且保持身份。"""
        initial = self.generate()
        self.assertEqual({UUID(d["uuid"]).version for d in initial["devices"]}, {4})
        self.assertEqual(len({d["uuid"] for d in initial["devices"]}), 2)
        self.assertEqual({d["port"] for d in initial["devices"]}, {18081, 18082})
        old = dict(initial, user="legacy", password="obsolete-password")
        deploy.lan.save(self.devices, json.dumps(old))
        deploy.lan.save(self.directory / "ONVIF接入.txt", old["password"])
        self.user["ips"] = ["192.168.20.23/32"]
        self.lan["rtspAddress"] = "192.168.20.2:8554"
        result = self.generate()
        self.assertEqual(initial["devices"], result["devices"])
        self.assertEqual(result["allowed"], self.user["ips"])
        self.assertEqual(result.keys(), {"devices", "allowed", "host", "rtsp_port"})
        self.assertEqual(result["host"], "192.168.20.2")
        self.assertEqual(stat.S_IMODE(self.directory.stat().st_mode), 0o700)
        for path in self.directory.iterdir():
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
            self.assertNotIn("private-source", path.read_text())
            self.assertNotIn(old["password"], path.read_text())
        unit = (self.directory / deploy.UNIT).read_text()
        self.assertIn("LoadCredential=devices.json:", unit)
        self.assertIn("PartOf=" + deploy.lan.UNIT, unit)
        details = (self.directory / "ONVIF接入.txt").read_text()
        self.assertIn("免密", details)
        for path in self.paths:
            self.assertIn("rtsp://192.168.20.2:8554/" + path, details)

    def test_mismatched_permissions_and_paths(self) -> None:
        """拒绝未授权路径、发布权限及不匹配的网段，不修改有效配置。"""
        original = self.generate()
        with (
            patch.dict(self.user, ips=["192.168.21.0/24"]),
            self.assertRaises(ValueError),
        ):
            self.generate()
        with (
            patch.dict(self.user["permissions"][0], action="publish"),
            self.assertRaises(ValueError),
        ):
            self.generate()
        for change in (
            {"user": "named"},
            {"pass": "unexpected"},
            {"ips": None},
            {"ips": []},
        ):
            with (
                self.subTest(change=change),
                patch.dict(self.user, change),
                self.assertRaises(ValueError),
            ):
                self.generate()
        del self.paths["door/h265"]
        with self.assertRaises(ValueError):
            self.generate()
        self.assertEqual(read_private(self.devices), original)

    def test_broken_registry(self) -> None:
        """已有的身份记录损坏时中止，避免自动生成与录像机登记不匹配的新身份。"""
        original = self.generate()
        first = original["devices"][0]
        for entries in ([], [first], [first, first], [*original["devices"], first]):
            deploy.lan.save(self.devices, json.dumps({"devices": entries}))
            with self.assertRaises(ValueError):
                self.generate()
        self.directory.chmod(0o755)
        with self.assertRaises(PermissionError):
            self.generate()
