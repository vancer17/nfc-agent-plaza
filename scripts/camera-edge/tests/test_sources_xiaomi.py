"""米家授权绑定的本地回归。全部数据为合成值，使用临时 Unix 套接字代替外网账户。"""

import json
import subprocess
import unittest
from unittest.mock import patch
from urllib.parse import parse_qs, urlsplit

from camera_edge.sources import parse_source, resolve, xiaomi_accounts
from camera_edge.xiaomi import bind_xiaomi, route_hint


def device(did: int = 111, host: str = "192.168.0.8", name: str = "模拟入口") -> dict[str, object]:
    """生成与 go2rtc Xiaomi 清单同构的单台虚拟设备。"""
    return {"name": name, "url": f"xiaomi://123:cn@{host}?did={did}&model=example.camera.test"}


def select(*rows: dict[str, object], channel: int = 1) -> dict[str, object]:
    """按模拟授权指定唯一设备名称，返回该镜头的私有候选配置。"""
    return bind_xiaomi(
        {"sources": list(rows)}, name="模拟入口", region="cn", account="123", token="V1:mock",
        quality="sd", channel=channel, owner_confirmed=True,
    )


class XiaomiTests(unittest.TestCase):
    """检查设备归属、镜头、重名和本地受限导入行为。"""

    def test_ambiguity(self) -> None:
        """拒绝重名、无匹配、共享相机、地区不符和未确认所有权。"""
        for rows in (
            (), (device(), device(112)), (device(name="已改名"),),
            (dict(device(), shared=True),), (dict(device(), isOwner=False),),
            (dict(device(), url="xiaomi://123:sg@192.168.0.8?did=111&model=example.camera.test"),),
            (dict(device(), url="xiaomi://124:cn@192.168.0.8?did=111&model=example.camera.test"),),
            (dict(device(), url="xiaomi://123:cn@192.168.0.8?did=110&did=111&model=example.camera.test"),),
        ):
            with self.subTest(rows=rows), self.assertRaises((ValueError, PermissionError)):
                select(*rows)
        with self.assertRaises(PermissionError):
            parse_source(dict(select(device()), owner_confirmed=False))

    def test_stable_binding(self) -> None:
        """IP 变化仍绑定原设备，双镜头必须独立，绝不把音频或临时密钥透传。"""
        first = parse_source(select(device(), device(222, name="另一台相机")))
        moved = parse_source(select(device(host="192.168.0.9")))
        second = parse_source(select(device(), channel=2))
        self.assertEqual(first.identity, moved.identity)
        self.assertNotEqual(first.identity, second.identity)
        self.assertNotIn("mock", repr(first))
        self.assertNotIn("channel=", resolve(first))
        params = parse_qs(urlsplit(resolve(second)).query)
        self.assertEqual(params["channel"], ["2"])
        self.assertEqual(params["audio"], ["0"])
        self.assertEqual(params["subtype"], ["sd"])
        self.assertEqual(xiaomi_accounts([first, second]), {"123": "V1:mock"})
        data = select(device())
        with self.assertRaises(ValueError):
            xiaomi_accounts([first, parse_source(dict(data, token="V1:changed"))])
        for suffix in ("&audio=1", "&client_private=mock", "&did=112", "#transport=udp", "&channel=1"):
            with self.assertRaises(ValueError):
                parse_source(dict(data, url=str(data["url"]) + suffix))

    def test_route_hint(self) -> None:
        """同网段、隧道和无路由可区分，不发包或在诊断输出中带出私有信息。"""
        with (patch("camera_edge.xiaomi.socket.socket") as udp,
              patch("camera_edge.xiaomi.subprocess.run") as interfaces):
            sock = udp.return_value.__enter__.return_value
            for host, kind, expected in (("192.168.0.2", "ether", True), ("10.0.0.1", "tun", False)):
                sock.getsockname.return_value = (host, 1234)
                link: dict[str, object] = {"link_type": "ether", "addr_info": [{"local": host, "prefixlen": 24}]}
                if kind == "tun":
                    link["linkinfo"] = {"info_kind": "tun"}
                interfaces.return_value = subprocess.CompletedProcess([], 0, json.dumps([link]).encode())
                self.assertEqual(route_hint(select(device())), {"udp_source_type": kind, "same_subnet": expected})
            sock.connect.side_effect = OSError
            with self.assertRaises(OSError):
                route_hint(select(device()))
            sock.send.assert_not_called()
            sock.sendto.assert_not_called()
