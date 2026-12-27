"""统一监控站点配置的派生、幂等、权限和禁用路径测试。"""

from __future__ import annotations

import json
import os
import stat
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import mock

import yaml

from scripts.monitor.site_config import read_site, render


class SiteConfigTests(unittest.TestCase):
    """验证站点 YAML 是唯一边界，内部地址和口令由渲染器派生且不漂移。"""

    def setUp(self) -> None:
        """准备兼容旧独立文件的站点样本，所有配置只写入临时目录。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.runtime = self.root / "runtime"
        self.site = self.root / "site.yaml"
        self.source_dir = self.root / "sources"
        self.source_dir.mkdir(mode=0o700)
        self.data = {
            "version": 1,
            "shopId": "shop-one",
            "capture": {
                "channels": {
                    "door": {
                        "port": 28554,
                        "path": "a" * 64,
                        "mac": "02:00:00:00:00:01",
                        "fps": 20,
                        "label": "入口",
                        "group": "前场",
                    }
                }
            },
            "relay": {"address": "127.0.0.1", "port": 29554},
            "lanRtsp": {"enabled": False},
            "onvif": {"enabled": False},
        }

    def write_site(self) -> None:
        """写入测试站点配置并保持 UTF-8 与私有权限。"""
        self.site.write_text(yaml.safe_dump(self.data, allow_unicode=True), encoding="utf-8")
        os.chmod(self.site, 0o600)

    def test_derives_internal_urls_and_preserves_secrets_on_rerender(self) -> None:
        """重跑只更新期望拓扑，不轮换设备密钥、中继口令或已保存身份。"""
        source = self.source_dir / "door.source.json"
        source.write_text(json.dumps({
            "kind": "xiaomi", "url": "xiaomi://123:cn@192.168.50.2?did=1234&model=chuangmi.camera.81ac1",
            "token": "V1:example", "owner_confirmed": True,
        }), encoding="utf-8")
        os.chmod(source, 0o600)
        self.write_site()
        summary = render(self.site, self.runtime, source_dir=self.source_dir)
        self.assertEqual(summary["channels"], ["door"])
        relay = json.loads((self.runtime / "relay.json").read_text(encoding="utf-8"))
        monitor = json.loads((self.runtime / "data/monitor/config.json").read_text(encoding="utf-8"))
        encoder = json.loads((self.runtime / "encoder.json").read_text(encoding="utf-8"))
        routes = json.loads((self.runtime / "capture/routes.json").read_text(encoding="utf-8"))
        self.assertEqual(routes["door"], {"port": 28554, "path": "a" * 64, "mac": "02:00:00:00:00:01"})
        self.assertEqual(encoder["door"]["fps"], 20)
        self.assertEqual(encoder["door"]["input"], f"rtsp://127.0.0.1:28554/{'a' * 64}")
        self.assertEqual(len(monitor["accessKey"]), 48)
        self.assertEqual(len({item["pass"] for item in relay["authInternalUsers"]}), 2)
        before = (monitor["accessKey"], sorted(item["pass"] for item in relay["authInternalUsers"]))
        self.assertEqual(stat.S_IMODE((self.runtime / "relay.json").stat().st_mode), 0o600)
        render(self.site, self.runtime)
        relay2 = json.loads((self.runtime / "relay.json").read_text(encoding="utf-8"))
        monitor2 = json.loads((self.runtime / "data/monitor/config.json").read_text(encoding="utf-8"))
        after = (monitor2["accessKey"], sorted(item["pass"] for item in relay2["authInternalUsers"]))
        self.assertEqual(after, before)

    def test_lan_and_onvif_share_derived_scope_and_preserve_uuid(self) -> None:
        """局域网出口和 ONVIF 只派生一次，重渲染保留设备 UUID。"""
        self.data["capture"]["channels"]["area"] = {
            "port": 28555, "path": "b" * 64, "mac": "02:00:00:00:00:02", "fps": 20,
        }
        self.data["relay"]["port"] = 30554
        self.data["lanRtsp"] = {
            "enabled": True,
            "bind": "192.168.50.20",
            "port": 9554,
            "cameras": ["door", "area"],
            "readers": ["192.168.50.0/24"],
        }
        self.data["onvif"] = {
            "enabled": True,
            "devices": {"door": {"port": 18081, "name": "Door"}, "area": {"port": 18082, "name": "Area"}},
        }
        self.write_site()
        devices = [{"addr_info": [{"local": "192.168.50.20", "prefixlen": 24}]}]
        with mock.patch("scripts.monitor.live.lan.subprocess.check_output", return_value=json.dumps(devices)):
            render(self.site, self.runtime)
            first = json.loads((self.runtime / "onvif/devices.json").read_text(encoding="utf-8"))
            render(self.site, self.runtime)
            second = json.loads((self.runtime / "onvif/devices.json").read_text(encoding="utf-8"))
        self.assertEqual(first["devices"][0]["uuid"], second["devices"][0]["uuid"])
        self.assertEqual(second["allowed"], ["192.168.50.0/24"])
        self.assertEqual(second["host"], "192.168.50.20")
        self.assertEqual(second["rtsp_port"], 9554)
        outbound = json.loads((self.runtime / "lan/mediamtx.json").read_bytes())
        self.assertEqual(outbound["rtspAddress"], "192.168.50.20:9554")
        self.assertIn("@127.0.0.1:30554/door", outbound["paths"]["door/h264"]["source"])

    def test_rejects_duplicate_ports_and_unreadable_source_directory(self) -> None:
        """输入冲突或来源缺失时在启动服务前失败，不生成半成品。"""
        self.data["capture"]["channels"]["area"] = {
            "port": 28554,
            "path": "b" * 64,
            "mac": "02:00:00:00:00:02",
            "fps": 20,
        }
        self.write_site()
        with self.assertRaisesRegex(ValueError, "端口"):
            read_site(self.site)
        self.data["capture"]["channels"].pop("area")
        self.write_site()
        with self.assertRaises(FileNotFoundError):
            render(self.site, self.runtime, source_dir=self.source_dir)


if __name__ == "__main__":
    unittest.main()
