"""统一监控站点配置的派生、幂等、权限和禁用路径测试。"""

from __future__ import annotations

import json
import os
import shutil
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

    def write_source(self) -> None:
        """准备已授权的合成采流来源，测试只模拟网络查询。"""
        source = self.source_dir / "door.source.json"
        source.write_text(json.dumps({
            "kind": "xiaomi", "url": "xiaomi://123:cn@192.168.50.2?did=1234&model=chuangmi.camera.81ac1",
            "token": "V1:example", "owner_confirmed": True,
        }), encoding="utf-8")
        os.chmod(source, 0o600)

    def test_derives_internal_urls_and_preserves_secrets_on_rerender(self) -> None:
        """重跑只更新期望拓扑，不轮换设备密钥、中继口令或已保存身份。"""
        self.write_source()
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

    def test_unified_site_preserves_legacy_material_and_regenerates_runtime(self) -> None:
        """迁移后只维护 monitor.site，删掉可重建运行目录也不会改变标定绑定。"""
        self.write_site()
        render(self.site, self.runtime)
        before = {name: (self.runtime / name).read_bytes() for name in (
            "capture/routes.json", "encoder.json", "data/monitor/config.json", "relay.json",
        )}
        del self.data["capture"]["channels"]["door"]["path"]
        config = self.root / "plaza.yaml"
        state = self.root / "private"
        config.write_text(yaml.safe_dump({"monitor": {
            "site": self.data, "gateway": {"rtspPort": 20554}, "vision": {"snapshotPort": 20555},
        }}))
        render(None, self.runtime, runtime_config=config, private_state=state)
        self.assertEqual(stat.S_IMODE((state / "identity.json").stat().st_mode), 0o600)
        shutil.rmtree(self.runtime)
        render(None, self.runtime, runtime_config=config, private_state=state)
        for name, content in before.items():
            self.assertEqual((self.runtime / name).read_bytes(), content)
        self.assertEqual(json.loads((self.runtime / "vision.json").read_bytes()), {
            "rtspPort": 20554, "snapshotPort": 20555,
        })

    def test_unified_site_generates_once_and_rejects_bad_input_without_rotation(self) -> None:
        """错误的私有路径、端口、重复 YAML 键与损坏的既有密钥均不能导致凭据轮换。"""
        config = self.root / "plaza.yaml"
        state = self.root / "private"
        data = {"monitor": {"site": self.data}}
        config.write_text(yaml.safe_dump(data))
        with self.assertRaisesRegex(ValueError, "path"):
            render(None, self.runtime, runtime_config=config, private_state=state)
        del self.data["capture"]["channels"]["door"]["path"]
        data["monitor"]["gateway"] = {"rtspPort": 18555}
        config.write_text(yaml.safe_dump(data))
        with self.assertRaisesRegex(ValueError, "端口冲突"):
            render(None, self.runtime, runtime_config=config, private_state=state)
        config.write_text("monitor: {}\nmonitor: {}\n")
        with self.assertRaisesRegex(ValueError, "重复键"):
            read_site(config)
        self.assertFalse(state.exists())
        del data["monitor"]["gateway"]
        config.write_text(yaml.safe_dump(data))
        render(None, self.runtime, runtime_config=config, private_state=state)
        routes = self.runtime / "capture/routes.json"
        before = routes.read_bytes()
        self.assertRegex(json.loads(before)["door"]["path"], "^[0-9a-f]{64}$")
        render(None, self.runtime, runtime_config=config, private_state=state)
        self.assertEqual(routes.read_bytes(), before)
        file = state / "identity.json"
        material = json.loads(file.read_bytes())
        material["accessKey"] = ""
        file.write_text(json.dumps(material))
        with self.assertRaisesRegex(ValueError, "密钥"):
            render(None, self.runtime, runtime_config=config, private_state=state)
        self.assertEqual(routes.read_bytes(), before)

    def test_preflight_only_checks_registered_device_and_does_not_write(self) -> None:
        """预检核对登记 IP 与 MAC，空目录不落盘，已部署时无论成功失败均不更新运行文件。"""
        self.write_source()
        config = self.root / "plaza.yaml"
        state = self.root / "private"
        del self.data["capture"]["channels"]["door"]["path"]
        config.write_text(yaml.safe_dump({"monitor": {"site": self.data}}))

        def run(check_only: bool) -> dict[str, object]:
            """以相同输入分别触发预检和正式渲染。"""
            return render(
                None, self.runtime, runtime_config=config, private_state=state,
                source_dir=self.source_dir, check_only=check_only,
            )

        def snapshot() -> dict[Path, tuple[bytes, int]]:
            """比对持久目录所有文件的内容及修改时间。"""
            return {
                p: (p.read_bytes(), p.stat().st_mtime_ns)
                for parent in (state, self.runtime) for p in parent.rglob("*") if p.is_file()
            }

        with mock.patch("scripts.monitor.site_config.verify_network") as network:
            self.assertEqual(run(True), {"checked": 1, "files": []})
            network.assert_called_once_with("192.168.50.2", "02:00:00:00:00:01")
            self.assertFalse(state.exists())
            self.assertFalse(self.runtime.exists())
            network.reset_mock()
            run(False)
            network.assert_not_called()
            before = snapshot()
            self.data["capture"]["channels"]["door"]["fps"] = 12
            config.write_text(yaml.safe_dump({"monitor": {"site": self.data}}))
            run(True)
            self.assertEqual(snapshot(), before)
            network.side_effect = ValueError("routed_network")
            with self.assertRaisesRegex(ValueError, "door routed_network"):
                run(True)
            self.assertEqual(snapshot(), before)
        with self.assertRaisesRegex(ValueError, "source-dir"):
            render(None, self.runtime, runtime_config=config, check_only=True)


if __name__ == "__main__":
    unittest.main()
