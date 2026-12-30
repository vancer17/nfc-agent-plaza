"""用合成网卡和临时目录验证门店网关切换，不触碰现场网关与业务服务。"""

import json
import os
import subprocess
import unittest
from ipaddress import IPv4Interface
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts.deploy import lan_gateway as edge


class LanGatewayTests(unittest.TestCase):
    """保持网卡选择、管理来源和地址发布时间的约束。"""

    def setUp(self) -> None:
        """默认连接门店路由器，同时接入一条监控网络。"""
        self.routes = [{"dst": "default", "dev": "eth1", "gateway": "10.1.1.1", "metric": 50},
                       {"dst": "default", "dev": "eth0", "gateway": "192.168.2.1", "metric": 10}]
        self.links = [{"ifname": dev, "flags": ["UP", "LOWER_UP", "BROADCAST"],
                       "addr_info": [{"local": ip, "prefixlen": 24, "scope": "global", "family": "inet"}]}
                      for dev, ip in [("eth0", "192.168.2.6"), ("eth1", "10.1.1.6")]]

    def test_local_selection(self) -> None:
        """优先路由、无网关时显式指定网卡、同优先级歧义。"""
        self.assertEqual(str(edge.select_lan(self.routes, self.links)), "192.168.2.6/24")
        self.assertEqual(str(edge.select_lan([], self.links, "eth1")), "10.1.1.6/24")
        self.routes[1]["metric"] = 50
        with self.assertRaises(ValueError):
            edge.select_lan(self.routes, self.links)
        self.links[1]["flags"].remove("LOWER_UP")
        with self.assertRaises(ValueError):
            edge.select_lan([], self.links, "eth1")

    def test_invalid_ranges_and_addresses(self) -> None:
        """拒绝公网、链路本地、覆盖公网的超大网段和同一网段的多个候选。"""
        for ip, mask in [("1.2.3.4", 24), ("169.254.0.1", 16), ("172.16.1.1", 8), ("10.0.0.1", 32)]:
            self.links[0]["addr_info"][0].update(local=ip, prefixlen=mask)
            with self.assertRaises(ValueError):
                edge.select_lan([], self.links, "eth0")
        info = self.links[1]["addr_info"]
        info.append({**info[0], "local": "10.1.1.8"})
        with self.assertRaises(ValueError):
            edge.select_lan([], self.links, "eth1")

    def test_trusted_devices(self) -> None:
        """不能把整个网段或门店以外的地址列为管理来源。"""
        lan = edge.select_lan(self.routes, self.links)
        self.assertEqual(edge.edge_environment(lan, "")["PLAZA_LAN_ADMINS"], "192.168.2.6")
        self.assertEqual(edge.edge_environment(lan, "192.168.2.15")["PLAZA_LAN_ADMINS"], "192.168.2.6 192.168.2.15")
        for value in ("192.168.2.0/24", "10.1.1.6", "192.168.2.255", "0.0.0.0", "::1", "anything"):
            with self.assertRaises(ValueError):
                edge.edge_environment(lan, value)

    def test_address_publication(self) -> None:
        """健康后才发布地址，重复检查不改文件，换网失败及断网后撤销旧地址。"""
        with TemporaryDirectory() as folder, patch.object(edge, "compose") as compose, patch.object(edge, "detect") as detect:
            public = Path(folder) / "public"
            origin = public / "origin"
            detect.return_value = edge.edge_environment(IPv4Interface("192.168.2.6/24"), "")
            edge.refresh(public)
            self.assertIn("--wait", compose.call_args.args)
            self.assertEqual(origin.read_text(), "http://192.168.2.6\n")
            stamp = origin.stat().st_mtime_ns
            edge.refresh(public)
            self.assertEqual(stamp, origin.stat().st_mtime_ns)
            detect.return_value = edge.edge_environment(IPv4Interface("10.1.1.6/24"), "")
            compose.side_effect = subprocess.CalledProcessError(1, "docker")
            with self.assertRaises(subprocess.CalledProcessError):
                edge.refresh(public)
            self.assertFalse(origin.exists())
            compose.side_effect = None
            edge.refresh(public)
            self.assertEqual(origin.read_text(), "http://10.1.1.6\n")
            detect.side_effect = ValueError("网卡离线")
            with self.assertRaises(ValueError):
                edge.refresh(public)
            self.assertFalse(origin.exists())
            self.assertIn("stop", compose.call_args.args)

    def test_web_mount(self) -> None:
        """用 Compose 实际合并确认只有 Web 获得只读地址目录，不挂载证书。"""
        env = {k: v for k, v in os.environ.items() if not k.startswith("PLAZA_")}
        env["PLAZA_STATE_ROOT"] = "/var/lib/edge-test"
        raw = subprocess.check_output(["docker", "compose", "--env-file", "deploy/.env.example",
            "-f", "deploy/compose.yaml", "-f", "deploy/compose.edge-web.yaml", "--profile", "*",
            "config", "--format", "json"], env=env, cwd=edge.ROOT, timeout=15)
        services = json.loads(raw)["services"]
        self.assertEqual(services["web"]["environment"]["CUSTOMER_ORIGIN_FILE"], "/run/plaza-lan/origin")
        self.assertEqual([(name, mount["source"], mount["read_only"]) for name, svc in services.items()
                          for mount in svc.get("volumes", []) if mount["target"] == "/run/plaza-lan"],
                         [("web", "/var/lib/edge-test/lan/public", True)])
