"""局域网 RTSP 分发的离线契约测试。使用临时中继、虚构地址和机位，不访问真实相机。"""

import json
import stat
import sys
import unittest
from dataclasses import asdict
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts.monitor.capture.service import Route, read_private

if sys.platform == "linux":
    from scripts.monitor.live import lan
    from scripts.monitor.live.deploy import provision

_HOST = "192.168.100.10"
_CLIENT = "192.168.100.50"


@unittest.skipUnless(sys.platform == "linux", "需 Linux systemd 部署环境")
class LanTests(unittest.TestCase):
    """验证原始和兼容码流复用、读写权限、私有材料分离和部署失败保护。"""

    def setUp(self) -> None:
        """创建真实私有文件，以模拟网卡替代当前机器的路由环境。"""
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.home = Path(folder.name)
        self.out = self.home / "lan"
        self.config = self.out / "mediamtx.json"
        self.inputs = {
            "door": Route(28554, "a" * 64, "02:00:00:00:00:01"),
            "area": Route(28555, "b" * 64, "02:00:00:00:00:02"),
        }
        path = self.home / "capture/routes.json"
        path.parent.mkdir(mode=0o700)
        path.write_text(json.dumps({k: asdict(r) for k, r in self.inputs.items()}))
        path.chmod(0o600)
        provision(self.home, self.inputs, "shop", 20)
        devices = [{"addr_info": [{"local": _HOST, "prefixlen": 24}]}]
        mock = patch.object(
            lan.subprocess, "check_output", return_value=json.dumps(devices)
        )
        mock.start()
        self.addCleanup(mock.stop)

    def generate(self, *, validator: str = "/bin/true") -> None:
        """执行完整文件装配，使用固定返回码的外部程序模拟配置校验成功和失败。"""
        lan.prepare(self.home, list(self.inputs), _HOST, [_CLIENT], Path(validator))

    def test_only_existing_sources_and_scoped_reads(self) -> None:
        """每路严格复用既有回环输入和单机位只读中继地址，禁止导出任何发布权限。"""
        self.generate()
        cfg = read_private(self.config)
        encoder = read_private(self.home / "encoder.json")
        private = read_private(self.home / "data/monitor/config.json")
        expected = {}
        for s in private["sources"]:
            name = s["id"]
            expected[f"{name}/h264"] = {"source": s["main"]}
            expected[f"{name}/h265"] = {"source": encoder[name]["input"]}
            self.assertNotIn(encoder[name]["output"], self.config.read_text())
        self.assertEqual(cfg["paths"], expected)
        self.assertEqual(cfg["rtspAddress"], f"{_HOST}:8554")
        self.assertEqual(cfg["rtspTransports"], ["tcp"])
        self.assertEqual(cfg["authMethod"], "internal")
        self.assertNotIn("rtspAuthMethods", cfg)
        self.assertTrue(cfg["pathDefaults"]["sourceOnDemand"])
        self.assertFalse(
            any(
                cfg[k]
                for k in [
                    "api",
                    "pprof",
                    "metrics",
                    "playback",
                    "webrtc",
                    "rtmp",
                    "srt",
                    "moq",
                    "hls",
                ]
            )
        )
        (user,) = cfg["authInternalUsers"]
        self.assertEqual(user["ips"], [_CLIENT + "/32"])
        self.assertEqual(user["user"], "any")
        self.assertNotIn("pass", user)
        self.assertEqual(
            user["permissions"], [{"action": "read", "path": p} for p in expected]
        )
        details = (self.out / "局域网取流.txt").read_text()
        unit = (self.out / lan.UNIT).read_text()
        for spec in cfg["paths"].values():
            self.assertNotIn(spec["source"], details + unit)
        self.assertIn("免密", details)
        for name in cfg["paths"]:
            self.assertIn(f"rtsp://{_HOST}:8554/{name}", details)
            self.assertIn(f"rtsp://127.0.0.1:8554/{name}", details)
        self.assertIn("ProtectHome=yes", unit)
        self.assertIn("DynamicUser=yes", unit)
        self.assertNotIn("plaza-live-vision", unit)
        self.assertIn("WantedBy=plaza-live.target", unit)
        for p in self.out.iterdir():
            self.assertEqual(stat.S_IMODE(p.stat().st_mode), 0o600)

    def test_loopback_forwards_only_to_local_export(self) -> None:
        """本机转发仅监听回环，连接已选的同机出口，单元定义中不含任何密码。"""
        self.generate()
        listener = (self.out / f"{lan.LOCAL}.socket").read_text()
        service = (self.out / f"{lan.LOCAL}.service").read_text()
        self.assertIn("ListenStream=127.0.0.1:8554", listener)
        self.assertIn("RestrictNetworkInterfaces=lo", service)
        self.assertIn(f"{_HOST}:8554", service)
        for spec in read_private(self.config)["paths"].values():
            self.assertNotIn(spec["source"], listener + service)
        self.assertIn(f"PartOf={lan.UNIT}", listener)

    def test_reader_boundary(self) -> None:
        """拒绝通配监听、未绑定的地址、跨网段放行、缺失机位及重复选择。"""
        for host, allow in [
            ("0.0.0.0", [_CLIENT]),
            ("127.0.0.1", [_CLIENT]),
            (_CLIENT, [_CLIENT]),
            (_HOST, []),
            (_HOST, ["192.168.0.0/16"]),
            (_HOST, ["0.0.0.0/0"]),
        ]:
            with self.subTest(host=host, allow=allow), self.assertRaises(ValueError):
                lan.network(host, allow)
        for names in [[], ["unknown"], ["area", "area"]]:
            with self.subTest(names=names), self.assertRaises((ValueError, KeyError)):
                lan.sources(self.home, names)
        self.assertEqual(
            set(lan.sources(self.home, ["door"])), {"door/h264", "door/h265"}
        )

    def test_default_interface(self) -> None:
        """默认网卡与私网地址唯一时自动生成回环及外部地址，歧义时要求显式选择。"""
        interfaces = [
            {"ifname": "eth0", "addr_info": [{"local": _HOST, "prefixlen": 26}]},
            {
                "ifname": "eth1",
                "addr_info": [{"local": "192.168.2.7", "prefixlen": 24}],
            },
        ]
        with patch.object(
            lan.subprocess,
            "check_output",
            side_effect=[json.dumps(interfaces), '[{"dev":"eth0"}]'],
        ):
            lan.prepare(self.home, list(self.inputs), None, None, Path("/bin/true"))
        details = (self.out / "局域网取流.txt").read_text()
        self.assertIn(f"rtsp://{_HOST}:8554/door/h264", details)
        self.assertIn("rtsp://127.0.0.1:8554/door/h264", details)
        for table in [[], [{"dev": "eth0"}, {"dev": "eth1"}]]:
            with (
                patch.object(
                    lan.subprocess,
                    "check_output",
                    side_effect=[json.dumps(interfaces), json.dumps(table)],
                ),
                self.assertRaises(ValueError),
            ):
                lan.network(None)

    def test_anonymous_upgrade_uses_connected_subnet(self) -> None:
        """默认从网卡掩码推导范围，覆盖旧账号出口与说明且不改变内部读写账户。"""
        self.out.mkdir(mode=0o700)
        relay = (self.home / "relay.json").read_bytes()
        old = {"user": "legacy", "pass": "unused-password"}
        lan.save(self.config, json.dumps({"authInternalUsers": [old]}))
        lan.save(self.out / "局域网取流.txt", old["pass"])
        devices = [{"addr_info": [{"local": _HOST, "prefixlen": 26}]}]
        with patch.object(
            lan.subprocess, "check_output", return_value=json.dumps(devices)
        ):
            lan.prepare(self.home, list(self.inputs), _HOST, None, Path("/bin/true"))
        (user,) = read_private(self.config)["authInternalUsers"]
        self.assertEqual(user["ips"], ["192.168.100.0/26"])
        self.assertEqual(user["user"], "any")
        for file in self.out.iterdir():
            self.assertNotIn(old["pass"], file.read_text())
        self.assertEqual((self.home / "relay.json").read_bytes(), relay)

    def test_no_unverified_changes(self) -> None:
        """拒绝非回环来源和混合权限，配置校验失败不会覆盖已有文件。"""
        self.generate()
        files = {p: p.read_bytes() for p in self.out.iterdir()}
        self.generate()
        with self.assertRaises(lan.subprocess.CalledProcessError):
            self.generate(validator="/bin/false")
        self.assertEqual(files, {p: p.read_bytes() for p in self.out.iterdir()})
        relayfile = self.home / "relay.json"
        cfg = read_private(relayfile)
        relayfile.write_text(json.dumps(dict(cfg, rtspAddress="192.168.100.111:29554")))
        with self.assertRaises(ValueError):
            self.generate()
        for account in cfg["authInternalUsers"]:
            account["permissions"].append({"action": "publish"})
        relayfile.write_text(json.dumps(cfg))
        with self.assertRaises(ValueError):
            self.generate()
