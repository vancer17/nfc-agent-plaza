"""离线检验实时门店安装边界。使用合成路由，不读取任何相机授权和运行目录。"""

import json
import os
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from urllib.parse import urlsplit

from scripts.monitor.capture.service import Route, read_private
from scripts.monitor.live.encoder import channels

if sys.platform == "linux":
    from scripts.monitor.live.deploy import provision, units


@unittest.skipUnless(sys.platform == "linux", "只针对 Linux / systemd")
class DeploymentTests(unittest.TestCase):
    """生成和解析真实文件，确保安装过程无法悄悄重置已标定源或混用机位读写权限。"""

    def setUp(self) -> None:
        """所有用例只使用临时的回环端点与虚构网卡。"""
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.inputs = {
            "door": Route(28554, "a" * 64, "02:00:00:00:00:01"),
            "area": Route(28555, "b" * 64, "02:00:00:00:00:02"),
        }

    def test_publish_and_read_permissions(self) -> None:
        """读取和发布均只授权一个本机路径，不能读取其他机位或上游私有别名。"""
        provision(self.home, self.inputs, "shop", 20)
        relay = read_private(self.home / "relay.json")
        self.assertEqual(relay["rtspAddress"], "127.0.0.1:29554")
        users = {u["user"]: u for u in relay["authInternalUsers"]}
        self.assertEqual(len({u["pass"] for u in users.values()}), 4)
        views = read_private(self.home / "data/monitor/config.json")
        sources = {v["id"]: v["main"] for v in views["sources"]}
        for spec in channels(self.home / "encoder.json"):
            self.assertEqual(spec.fps, 20)
            self.assertEqual(
                urlsplit(spec.source).path, "/" + self.inputs[spec.name].path
            )
            self.assertNotIn(self.inputs[spec.name].path, json.dumps(views))
            for action, url in (
                ("read", sources[spec.name]),
                ("publish", spec.destination),
            ):
                parsed = urlsplit(url)
                acl = users[parsed.username]
                self.assertEqual(acl["ips"], ["127.0.0.1"])
                self.assertEqual(acl["pass"], parsed.password)
                self.assertEqual(parsed.path, "/" + spec.name)
                self.assertEqual(
                    acl["permissions"], [{"path": spec.name, "action": action}]
                )

    def test_refuses_to_rotate_existing_secrets(self) -> None:
        """文件内容和权限不随再次初始化改变。"""
        provision(self.home, self.inputs, "shop", 20)
        path = self.home / "data/monitor/config.json"
        before = path.read_bytes()
        with self.assertRaises(FileExistsError):
            provision(self.home, self.inputs, "another", 25)
        self.assertEqual(path.read_bytes(), before)
        self.assertEqual(os.stat(path).st_mode & 0o077, 0)

    def test_units_are_isolated(self) -> None:
        """按机位分别托管，播放服务无视觉依赖，凭据不写入服务定义。"""
        root = Path("/opt/plaza")
        files = units(root, self.home, Path("/usr/bin/node"), list(self.inputs))
        for name, route in self.inputs.items():
            self.assertIn(
                f"plaza-live-encoder@{name}.service", files["plaza-live.target"]
            )
            self.assertNotIn(route.path, "".join(files.values()))
        for kind in ("gateway", "web", "encoder@", "relay"):
            unit = files[f"plaza-live-{kind}.service"]
            self.assertNotIn("plaza-live-vision", unit)
            self.assertIn(f"InaccessiblePaths=-{self.home}/capture", unit)
        with self.assertRaises(ValueError):
            units(
                Path("/opt/invalid%p"),
                self.home,
                Path("/usr/bin/node"),
                list(self.inputs),
            )
