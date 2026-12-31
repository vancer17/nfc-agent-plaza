"""Q1 监控换网验收。使用临时目录和模拟网卡，不触碰在线摄像头、注册信息或 Docker。"""

import json
import subprocess
import unittest
from ipaddress import IPv4Interface
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from deploy.arm64 import monitor_lan as monitor
from deploy.arm64.render import compose


class MonitorLanTests(unittest.TestCase):
    def setUp(self):
        """登记原门店，模拟固定读者和两个对外端口。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name)
        self.private = root / "lan/monitor"
        self.home = monitor.Site(IPv4Interface("192.168.42.9/24"), "first-router")
        self.enterContext(patch.multiple(monitor, DATA=root, PRIVATE=self.private, HOME=self.private / "home.json"))
        self.enterContext(patch.object(monitor.os, "chown"))
        self.enterContext(patch.object(monitor.os, "fchown"))
        self.current = self.enterContext(patch.object(monitor, "current", return_value=self.home))
        self.run = self.enterContext(patch.object(monitor.subprocess, "run"))
        monitor.enroll(self.home)
        self.rtsp = root / "runtime/lan/mediamtx.json"
        self.onvif = root / "runtime/onvif/devices.json"
        for path in (self.rtsp, self.onvif):
            path.parent.mkdir(parents=True)
        self.rtsp.write_text(json.dumps({"rtspAddress": "192.168.42.9:8554",
                                         "authInternalUsers": [{"ips": ["192.168.42.45/32"]}]}))
        self.onvif.write_text(json.dumps({"host": "192.168.42.9", "allowed": ["192.168.42.45/32"]}))

    def test_address_change_and_return(self):
        """同店新地址只改监听，模板保持不变，读者仍是指定的单个地址。"""
        site = monitor.Site(IPv4Interface("192.168.42.31/24"), self.home.identity)
        self.current.return_value = site
        self.assertEqual(monitor.activate(site), monitor.LIVE + monitor.EXPORTS)
        env = self.run.call_args_list[0].kwargs["env"]
        self.assertEqual(env["PLAZA_MONITOR_BIND"], "192.168.42.31")
        self.assertEqual(env["PLAZA_MONITOR_NETWORK_ID"], self.home.identity)
        rtsp = json.loads((self.private / "lan/mediamtx.json").read_text())
        onvif = json.loads((self.private / "onvif/devices.json").read_text())
        self.assertEqual(rtsp["rtspAddress"], "192.168.42.31:8554")
        self.assertEqual(rtsp["authInternalUsers"][0]["ips"], ["192.168.42.45/32"])
        self.assertEqual(onvif, {"host": "192.168.42.31", "allowed": ["192.168.42.45/32"]})
        self.assertEqual(json.loads(self.onvif.read_text())["host"], "192.168.42.9")

    def test_away(self):
        """即使租到了相同 IP，也不能把新场地自动认领为授权门店。"""
        for site in (monitor.Site(self.home.lan, "another-router"), monitor.Site(self.home.lan, ""),
                     monitor.Site(IPv4Interface("10.9.4.55/23"), self.home.identity)):
            with self.subTest(site=site):
                self.run.reset_mock()
                self.current.return_value = site
                self.assertEqual(monitor.activate(site), monitor.LIVE)
                stop, start = self.run.call_args_list
                self.assertIn("stop", stop.args[0])
                self.assertEqual(stop.args[0][-2:], list(monitor.EXPORTS))
                self.assertEqual(start.args[0][-2:], list(monitor.LIVE))
                self.assertEqual(start.kwargs["env"]["PLAZA_MONITOR_NETWORK_ID"], site.identity)
                with self.assertRaises((FileExistsError, ValueError)):
                    monitor.enroll(site)
        self.current.return_value = self.home
        self.assertEqual(monitor.activate(self.home), monitor.LIVE + monitor.EXPORTS)

    def test_reject_broad_export(self):
        """禁止把单店授权扩大到非直连地址。"""
        self.onvif.write_text(json.dumps({"host": "192.168.42.9", "allowed": ["192.168.0.0/16"]}))
        with self.assertRaises(ValueError):
            monitor.project_exports(self.home)

    def test_router_identity(self):
        """网关换设备而 IP 未变时也要触发重配。缓存与主动确认应得到相同标记。"""
        route = "default via 192.168.42.1 dev eth0 metric 100\n"
        neighbor = "192.168.42.1 lladdr 02:00:00:00:00:01 REACHABLE\n"
        with patch.object(monitor.subprocess, "check_output",
                          side_effect=[route, neighbor, route, "", route, "", ""]):
            first = monitor.router_id("eth0", self.home.lan)
            self.run.return_value = subprocess.CompletedProcess([], 0, "Unicast reply [02:00:00:00:00:01]")
            self.assertTrue(first)
            self.assertEqual(first, monitor.router_id("eth0", self.home.lan))
            self.run.return_value = subprocess.CompletedProcess([], 0, "Unicast reply [02:00:00:00:00:02]")
            self.assertNotEqual(first, monitor.router_id("eth0", self.home.lan))
            self.assertEqual(monitor.router_id("eth0", self.home.lan), "")

    def test_managed_services(self):
        """Docker 冷启动不能先按旧网络恢复监听。其他容器不继承局域网参数。"""
        services = compose()["services"]
        for name in monitor.LIVE + monitor.EXPORTS:
            self.assertEqual(services[name]["profiles"], ["lan-monitor"])
            self.assertTrue(services[name]["restart"].startswith("on-failure"))
        self.assertNotIn("MONITOR_WEBRTC_BIND", services["monitor-capture"]["environment"])
        self.assertIn("MONITOR_WEBRTC_BIND", services["monitor-gateway"]["environment"])
        self.assertIn("PLAZA_MONITOR_BIND", services["monitor-device-manager"]["environment"])


if __name__ == "__main__":
    unittest.main()
