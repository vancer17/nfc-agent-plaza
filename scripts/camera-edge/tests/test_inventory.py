"""米家自动换址回归。只使用合成设备，真实网关仅在独立回环环境查询本地账号。"""

import os
import socket
import sys
import tempfile
import unittest
from http.client import HTTPResponse
from pathlib import Path
from threading import Thread
from unittest.mock import patch

from camera_edge.inventory import (
    InventoryError,
    fetch_inventory,
    inventory_key,
    refreshed_source,
)
from camera_edge.xiaomi import inventory


def _binding() -> dict[str, object]:
    """为第二镜头构造带子设备和独立画质的原始私有配置。"""
    return {
        "kind": "xiaomi", "token": "V1:sample", "owner_confirmed": True,
        "url": "xiaomi://123:cn@192.168.7.10?did=111&model=test.camera.a&subdid=222&channel=2&subtype=sd&audio=0",
    }


def _row(did: str = "111", host: str = "192.168.7.12", mac: str = "02:0A:00:00:00:10") -> dict[str, object]:
    """使用与 go2rtc 清单相同的设备描述，不提供镜头级配置。"""
    return {
        "name": "换名后的设备", "url": f"xiaomi://123:cn@{host}?did={did}&model=test.camera.a",
        "info": f"ip: {host}, mac: {mac}",
    }


class InventoryTests(unittest.TestCase):
    """只允许授权设备地址变化，拒绝歧义、身份漂移与区域混用。"""

    def test_key_per_authorization(self) -> None:
        """地址和镜头不影响同账号查询去重，地区或授权变化时不得复用缓存。"""
        original = _binding()
        key = inventory_key(original)
        self.assertEqual(inventory_key(dict(original, url=_row()["url"])), key)
        url = str(original["url"])
        for other in (
            dict(original, token="V1:changed"),
            dict(original, url=url.replace(":cn@", ":sg@")),
            dict(original, url=url.replace("123:", "234:")),
        ):
            self.assertNotEqual(inventory_key(other), key)

    def test_moved_and_renamed(self) -> None:
        """按 DID 识别同名相机，保留子设备、原镜头、画质与禁音，旧记录不被原地改写。"""
        original = _binding()
        rows = [_row("444", "192.168.7.10", "02:0a:00:00:00:11"), _row()]
        candidate, mac = refreshed_source({"sources": rows}, original)
        self.assertEqual(mac, "02:0a:00:00:00:10")
        self.assertEqual(original, _binding())
        self.assertEqual(candidate, dict(original, url=str(original["url"]).replace(".10?", ".12?")))
        minimal = dict(original, url=_row()["url"])
        self.assertEqual(refreshed_source({"sources": [_row()]}, minimal)[0], minimal)

    def test_ambiguous_inventory(self) -> None:
        """丢失、重号、共享、异地、伪造地址、网卡冲突或同主机指向不同 DID 均不得放行。"""
        row = _row()
        url = str(row["url"])
        for rows, code in (
            ([], "device_missing"),
            ([_row("444")], "device_missing"),
            ([row, row], "identity_conflict"),
            ([dict(row, shared=True)], "identity_conflict"),
            ([dict(row, isOwner=False)], "identity_conflict"),
            ([dict(row, url=url.replace("123:", "456:"))], "identity_conflict"),
            ([dict(row, url=url.replace(":cn@", ":sg@"))], "identity_conflict"),
            ([dict(row, url=url.replace("camera.a", "camera.b"))], "identity_conflict"),
            ([dict(row, url=url + "&channel=2")], "identity_conflict"),
            ([dict(row, url=url + "&audio=1")], "inventory_invalid"),
            ([dict(row, url=url + "&other=1")], "inventory_invalid"),
            ([dict(row, url=url.replace("192.168.7.12", "127.0.0.1"))], "inventory_invalid"),
            ([dict(row, info="")], "address_conflict"),
            ([dict(row, info=str(row["info"]).replace(".12", ".13"))], "address_conflict"),
            ([_row(mac="00:00:00:00:00:00")], "address_conflict"),
            ([_row(mac="01:00:00:00:00:01")], "address_conflict"),
            ([_row("777", "192.168.7.13"), row], "address_conflict"),
            ([_row("777", mac="02:09:08:07:06:05"), row], "address_conflict"),
            ([{}], "inventory_invalid"),
        ):
            with self.subTest(reason=code), self.assertRaises(InventoryError) as error:
                refreshed_source({"sources": rows}, _binding())
            self.assertEqual(str(error.exception), code)
            self.assertEqual(error.exception.code, code)

    def test_rejected_before_launch(self) -> None:
        """不启动未经校验的可执行文件，不使用非米家或未确认的设备。"""
        for data, reason in (
            (_binding(), "inventory_unavailable"),
            (dict(_binding(), owner_confirmed=False), "auth_required"),
            (dict[str, object](kind="rtsp", url="rtsp://127.0.0.1/test"), "inventory_invalid"),
        ):
            with self.assertRaises(InventoryError) as error:
                fetch_inventory(Path(sys.executable), data)
            self.assertEqual(str(error.exception), reason)

    def test_upstream_errors(self) -> None:
        """真实 Unix HTTP 交互，区分上游明确拒绝、暂无设备和普通云端故障。"""
        with tempfile.TemporaryDirectory() as temp, socket.socket(socket.AF_UNIX) as server:
            path = Path(temp) / "api.sock"
            server.bind(str(path))
            server.listen(1)
            server.settimeout(3)

            def answer(status: int, body: bytes) -> None:
                """模拟上游包装的失败响应，不连接真实云端。"""
                with server.accept()[0] as client:
                    client.recv(4096)
                    client.sendall(f"HTTP/1.1 {status} Error\r\n\r\n".encode() + body)

            for status, body, expected in (
                (403, b"forbidden", PermissionError),
                (500, b"xiaomi: 401 Unauthorized\n", PermissionError),
                (500, b"xiaomi: invalid token", PermissionError),
                (500, b'xiaomi: {"description":"Invalid credential","token":"private data"}', PermissionError),
                (500, b'xiaomi: {"code":403,"details":"private data"}', PermissionError),
                (500, b'xiaomi: {"description":"temporary error","details":"invalid token"}', OSError),
                (500, b"transient error with private data", OSError),
                (404, b"no sources\n", None),
            ):
                thread = Thread(target=answer, args=(status, body))
                thread.start()
                try:
                    if expected is None:
                        self.assertEqual(inventory(path, "123", "cn", "fake"), {"sources": []})
                    else:
                        with self.assertRaises(expected) as error:
                            inventory(path, "123", "cn", "fake")
                        self.assertIs(type(error.exception), expected)
                        self.assertNotIn("private data", str(error.exception))
                finally:
                    thread.join(3)

    def test_isolated_gateway(self) -> None:
        """用锁定版本核对仅 Unix 监听、本地鉴权和清理，拦下唯一会向外发起请求的调用。"""
        binary = Path(sys.executable).parent / "go2rtc"
        if not binary.exists() or {name for _, name in socket.if_nameindex()} != {"lo"}:
            self.skipTest("需要独立的回环命名空间与固定版本的 go2rtc")
        found: list[Path] = []

        def query(path: Path, user: str, region: str, authorization: str) -> object:
            """查询匿名本地接口和被禁路径，不给网关发送真实设备请求。"""
            found.append(path)
            if not user:
                return inventory(path, "", "", authorization)
            self.assertEqual((user, region), ("123", "cn"))
            self.assertEqual(os.stat(path.parent).st_mode & 0o777, 0o700)
            for endpoint, status in (("/api/xiaomi", 401), ("/", 404), ("/api/config", 404)):
                with socket.socket(socket.AF_UNIX) as client:
                    client.settimeout(2)
                    client.connect(str(path))
                    auth = "" if status == 401 else f"Authorization: Basic {authorization}\r\n"
                    client.sendall(f"GET {endpoint} HTTP/1.1\r\nHost: localhost\r\n{auth}\r\n".encode())
                    with HTTPResponse(client) as response:
                        response.begin()
                        self.assertEqual(response.status, status)
            for table in (Path("/proc/net/tcp"), Path("/proc/net/tcp6")):
                if table.exists():
                    self.assertFalse(any(line.split()[3] == "0A" for line in table.read_text().splitlines()[1:]))
            raise PermissionError("sensitive fixture")

        with patch("camera_edge.inventory.inventory", query), self.assertRaises(InventoryError) as error:
            fetch_inventory(binary, _binding())
        self.assertEqual(error.exception.code, "auth_required")
        self.assertEqual(len(found), 2)
        self.assertFalse(found[0].parent.exists())
