"""门店摄像头的只读选路、单设备邻居核验和 CS2 防火墙摘要测试，不使用真实网络。"""

import json
import os
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from camera_edge import network
from camera_edge.network import PathCheck, inspect_path, normalize_mac

# 本文件仅使用无对应设备的合成地址，所有 iproute2 结果均由测试提供。
_CAMERA = "192.168.32.8"
_HOST = "192.168.32.3"
_MAC = "02:0a:33:44:b5:c6"
_OTHER = "02:0a:33:44:b5:cf"


def _local(mac: str = _MAC, state: str = "REACHABLE") -> list[list[dict[str, object]]]:
    """构造内核对单台设备的路由、出口网卡与邻居缓存三个回答。"""
    return [
        [{"dst": _CAMERA, "dev": "lan10", "prefsrc": _HOST}],
        [{"ifname": "lan10", "link_type": "ether", "addr_info": [{"local": _HOST, "prefixlen": 24}]}],
        [{"dst": _CAMERA, "lladdr": mac, "state": [state]}],
    ]


class NetworkTests(unittest.TestCase):
    """从已授权相机出发，诊断不会推断其他地址或把网络线索误当作认证。"""

    def test_invalid_endpoint(self) -> None:
        """规范三种有效 MAC 写法，无效单播地址或命令注入不应进入系统查询。"""
        for value in (_MAC, _MAC.upper().replace(":", "-"), _MAC.replace(":", "")):
            self.assertEqual(normalize_mac(value), _MAC)
        with patch("camera_edge.network._ip") as query:
            for bad in (None, 12, "", "00:00:00:00:00:00", "01:33:44:55:66:77",
                        "ff:ff:ff:ff:ff:ff", "02-00:11:22:33:44", _MAC + "\n"):
                with self.assertRaises(ValueError):
                    normalize_mac(bad)
            for address, mac in (("localhost", _MAC), ("1.2.3.4", _MAC), ("127.0.0.1", _MAC),
                                 (_CAMERA + "\nlink show", _MAC), (_CAMERA, "../:bad")):
                self.assertEqual(inspect_path(address, mac, require_firewall=False).code, "invalid_endpoint")
            query.assert_not_called()

    def test_targeted_queries(self) -> None:
        """仅查询一个已知 IP 的选路及同出口缓存，无敏感进程参数、日志或公开字段。"""
        rows = [subprocess.CompletedProcess([], 0, json.dumps(data).encode()) for data in _local()]
        with patch("camera_edge.network.subprocess.run", side_effect=rows) as command:
            result = inspect_path(_CAMERA, _MAC, require_firewall=False)
        self.assertEqual(result.public(), {"code": "ready", "neighbor": "match", "firewall": "not_checked"})
        self.assertEqual(result.details()["local_ip"], _HOST)
        for value in (_CAMERA, _HOST, _MAC, "lan10"):
            self.assertNotIn(value, repr(result) + json.dumps(result.public()))
        self.assertEqual([call.kwargs["input"] for call in command.call_args_list], [
            f"route get {_CAMERA} ipproto udp dport 32108\n".encode(),
            b"address show dev lan10\n",
            f"neigh show to {_CAMERA}/32 dev lan10\n".encode(),
        ])
        for call in command.call_args_list:
            self.assertNotIn(_CAMERA, repr(call.args))

    def test_route_diagnostics(self) -> None:
        """区分网关、代理、断网、无效接口与不可信的命令结果，不对其它网段查询 MAC。"""
        for change, expected in (({"gateway": "192.168.32.1"}, "routed_network"),
                                 ({"dev": "lan10\nlink show"}, "network_check_failed"),
                                 ({"type": "broadcast"}, "invalid_endpoint"),
                                 ({"type": "local"}, "invalid_endpoint")):
            rows = _local()
            rows[0][0].update(change)
            with patch("camera_edge.network._ip", side_effect=rows) as query:
                self.assertEqual(inspect_path(_CAMERA, _MAC, require_firewall=True).code, expected)
                self.assertLess(query.call_count, 3)
        rows = _local()
        rows[1][0]["linkinfo"] = {"info_kind": "tun"}
        with patch("camera_edge.network._ip", side_effect=rows):
            self.assertEqual(inspect_path(_CAMERA, _MAC, require_firewall=True).code, "tunnel_route")
        for err, wanted in ((b"RTNETLINK answers: Network is unreachable", "no_route"),
                            (b"Bad argument", "network_check_failed")):
            proc = subprocess.CompletedProcess([], 2, b"", err)
            with patch("camera_edge.network.subprocess.run", return_value=proc):
                self.assertEqual(inspect_path(_CAMERA, _MAC, require_firewall=False).code, wanted)

    def test_neighbor_conflict(self) -> None:
        """不把缺少邻居视为地址复用；已有不同 MAC 时拒绝继续，即使邻居已陈旧。"""
        for state in ("REACHABLE", "STALE"):
            with patch("camera_edge.network._ip", side_effect=_local(_OTHER, state)):
                result = inspect_path(_CAMERA, _MAC, require_firewall=True)
            self.assertEqual((result.code, result.neighbor), ("neighbor_conflict", "conflict"))
            self.assertNotIn(_OTHER, json.dumps(result.details()))
        for row in ([], [{"dst": _CAMERA, "state": ["INCOMPLETE"]}], _local(state="STALE")[-1]):
            with patch("camera_edge.network._ip", side_effect=[*_local()[:2], row]):
                result = inspect_path(_CAMERA, _MAC, require_firewall=False)
            self.assertEqual((result.code, result.neighbor), ("ready", "unknown"))


class EvidenceTests(unittest.TestCase):
    """核查只读管理员快照的隔离性，测试绝不触碰宿主机配置和规则。"""

    def setUp(self) -> None:
        """隔离配置与端口范围文件；根权限测试另在用户命名空间内执行。"""
        home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.evidence = home / "published"
        self.evidence.mkdir(mode=0o700)
        self.config = home / "admin"
        self.config.touch(mode=0o600)
        self.ports = home / "ports"
        self.ports.write_text("32768 61000\n")
        self.peer = self.evidence / _MAC
        self.enterContext(patch.multiple(network, _CONFIG=self.config, _EVIDENCE=self.evidence, _PORTS=self.ports))

    def inspect(self) -> PathCheck:
        """替代 ip 命令真实返回值，文件权限和摘要内容走实际核验流程。"""
        with patch("camera_edge.network._ip", side_effect=_local()):
            return inspect_path(_CAMERA, _MAC, require_firewall=True)

    def test_absent_or_untrusted(self) -> None:
        """缺少规则辅助单元、普通用户自建或过宽权限文件均不能授权换址。"""
        self.assertEqual(self.inspect().code, "firewall_unavailable")
        self.peer.write_text("32768 61000\nlan10 192.168.32.3 1000\n" + _CAMERA + " " + _MAC)
        self.evidence.chmod(0o710)
        self.peer.chmod(0o644)
        self.assertEqual(self.inspect().code, "firewall_unavailable")
        self.peer.chmod(0o640)
        self.assertEqual(self.inspect().code, "firewall_unavailable")
        self.peer.unlink()
        self.peer.symlink_to(self.config)
        self.assertEqual(self.inspect().code, "firewall_unavailable")

    @unittest.skipUnless(os.getuid() == 0 and shutil.which("setfacl") and shutil.which("getfacl"),
                         "须在隔离用户命名空间内以 root 和 ACL 工具验证")
    def test_published_evidence(self) -> None:
        """核对真实 ACL、配置后改、错误接口、端口范围变更与目录撤权。"""
        self.peer.touch(mode=0o600)
        snapshot = f"32768 61000\nlan10 {_HOST} 0\n{_CAMERA} {_MAC}\n"
        self.peer.write_text(snapshot)
        subprocess.run(["setfacl", "-m", "u:0:--x", self.evidence], check=True)
        subprocess.run(["setfacl", "-m", "u:0:r--", self.peer], check=True)
        self.assertEqual(self.inspect().code, "ready")
        self.peer.write_text(snapshot.replace("lan10", "lan19"))
        result = self.inspect()
        self.assertEqual(result.code, "firewall_mismatch")
        self.assertIn("lan19", repr(result.details()))
        self.assertNotIn("lan19", repr(result.public()))
        self.peer.write_text(snapshot)
        self.ports.write_text("30001 61000\n")
        self.assertEqual(self.inspect().code, "firewall_stale")
        self.ports.write_text("32768 61000\n")
        future = self.peer.stat().st_mtime_ns + 1_000_000_000
        os.utime(self.config, ns=(future, future))
        self.assertEqual(self.inspect().code, "firewall_stale")
        self.peer.unlink()
        self.assertEqual(self.inspect().code, "firewall_mismatch")
        self.evidence.chmod(0o700)
        self.assertEqual(self.inspect().code, "firewall_unavailable")
