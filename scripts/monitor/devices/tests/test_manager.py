"""标准摄像头命令的离线验收。真实读写临时私有文件，网卡、摄像头和所有媒体进程使用替身。"""

import json
import socket
import stat
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
from unittest.mock import patch

from scripts.monitor.capture.service import read_private
from scripts.monitor.devices import admission, client, manager, media
from scripts.monitor.devices.admission import DeviceError
from scripts.monitor.devices.service import Handler
from scripts.monitor.site_config import _write

_BIND = "192.168.72.10"
_OWN = "192.168.72.11"
_HOST = "192.168.72.20"
_READER = "192.168.72.30"
_UUID = "c8c7c747-c563-4d98-a525-17a4bc755a62"
_SESSION = "a" * 64
_ACCOUNT = {"username": "readonly", "password": "secret@camera"}
_LEGACY = {"id": "door", "cameraId": "entry", "label": "入口", "shopId": "shop",
           "enabled": True, "main": "rtsp://127.0.0.1:18554/door"}


def recorder(host: str, *_args) -> dict:
    """同一台合成录像机的两路视频，第一路同时提供主、子码流。"""
    return {"identity": _UUID, "name": "测试录像机", "channels": [
        {"key": "one", "label": "大厅", "main": f"rtsp://{host}/one/main", "sub": f"rtsp://{host}/one/sub"},
        {"key": "two", "label": "后门", "main": f"rtsp://{host}/two/main"},
    ]}


def sample(url: str, *, preview: bool = False, timeout: float = 10) -> dict:
    """模拟已解码的静音媒体信息，只有首通道主流需要 H.265 转换。"""
    if preview:
        return {"image": "data:image/jpeg;base64,eA=="}
    if url.endswith("/one/main"):
        return {"codec": "h265", "width": 1920, "height": 1080, "fps": 20, "convert": True}
    return {"codec": "h264", "width": 640, "height": 480, "fps": 15, "convert": False}


class ManagerTests(unittest.TestCase):
    """按工作台的请求顺序校验候选、授权、确认、共享、停用和恢复。"""

    def setUp(self) -> None:
        """用真实站点合并逻辑和临时身份材料，隔离进程与所有网卡访问。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        self.config = root / "monitor/config.json"
        self.private = root / "private"
        self.temp = root / "temporary"
        _write(self.config, {"accessKey": "a" * 48, "sources": [_LEGACY]})
        interfaces = [{"ifname": "eth0", "addr_info": [
            {"local": _BIND, "prefixlen": 24}, {"local": _OWN, "prefixlen": 24},
        ]}]
        self.enterContext(patch.object(admission.subprocess, "check_output", return_value=json.dumps(interfaces)))
        self.network = admission.Network(_BIND)
        self.inspect = self.enterContext(patch.object(client, "inspect_device", side_effect=recorder))
        self.discover = self.enterContext(patch.object(client, "discover", return_value=[]))
        self.sample = self.enterContext(patch.object(media, "sample", side_effect=sample))
        self.broker = self.enterContext(patch.object(manager, "Broker", autospec=True)).return_value
        self.broker.status.side_effect = lambda c: "unknown" if c["enabled"] else "disabled"
        self.sharing = self.enterContext(patch.object(manager, "Sharing", autospec=True)).return_value
        self.sharing.rtsp_port, self.sharing.base_port = 18564, 18100
        self.service = self.create_service()

    def create_service(self) -> manager.Manager:
        """模拟首次启动或从同一份私有登记恢复服务。"""
        instance = manager.Manager("shop", self.network, self.config, self.private, self.temp)
        self.addCleanup(instance.close)
        return instance

    def command(self, action: str, *, session: str = _SESSION, **fields) -> dict:
        """发送一个会话命令，写操作默认使用本地当前版本。"""
        request = {"action": action, **fields}
        if action not in ("discover", "list", "connect", "preview"):
            request.setdefault("version", self.service.state["version"])
        return self.service.handle(request, session)

    def connect(self, **fields) -> dict:
        """用户选择录像机并提交只读授权。"""
        return self.command("connect", **{"kind": "onvif", "host": _HOST, **_ACCOUNT, **fields})

    def add(self, *keys: str) -> dict:
        """显式确认所选通道，不通过发现自动登记。"""
        return self.command("add", ticket=self.connect()["ticket"], keys=list(keys))

    def snapshot(self) -> tuple[bytes, ...]:
        """保存权威登记、标准投影和合并配置，比较失败前后的实际文件。"""
        return tuple(path.read_bytes() for path in (self.service.registry, self.service.projection, self.config))

    def test_discovery_filters_self_and_does_not_authorize(self) -> None:
        """发现只返回候选，排除本机多个接口，短时间重复搜索受限。"""
        self.discover.return_value = [{"host": host} for host in (_BIND, _OWN, _HOST)]
        self.assertEqual(self.command("discover"), {"candidates": [{"host": _HOST}]})
        with self.assertRaises(DeviceError) as error:
            self.command("discover")
        self.assertEqual(error.exception.status, 429)
        self.assertEqual(self.command("list")["devices"], [])
        self.inspect.assert_not_called()
        self.sample.assert_not_called()
        self.assertFalse(self.service.registry.exists())

    def test_unix_command_rejects_wrong_shop_and_invalid_session(self) -> None:
        """只在进程内用 Unix 套接字对模拟命令，不向局域网打开任何端口。"""
        for shop, session, expected in (("other", _SESSION, 403), ("shop", "bad", 403), ("shop", _SESSION, 200)):
            with self.subTest(shop=shop, status=expected):
                payload = json.dumps({"shopId": shop, "session": session, "command": {"action": "list"}}).encode()
                sender, receiver = socket.socketpair()
                with sender, receiver:
                    sender.settimeout(2)
                    sender.sendall(f"POST /command HTTP/1.0\r\nContent-Length: {len(payload)}\r\n\r\n".encode() + payload)
                    Handler(receiver, "", SimpleNamespace(manager=self.service))
                    response = sender.recv(4096)
                self.assertIn(f" {expected} ".encode(), response.splitlines()[0])
                self.assertNotIn(session.encode(), response)
        self.inspect.assert_not_called()
        self.sample.assert_not_called()

    def test_authorization_preview_confirm_and_add_channel(self) -> None:
        """新通道预览优先子流，已接入通道预览与扩展均复用本机中继。"""
        connection = self.connect(uuid=_UUID)
        ticket = connection["ticket"]
        self.assertEqual([c["hasSub"] for c in connection["channels"]], [True, False])
        self.assertNotIn("rtsp://", str(connection))
        self.assertNotIn("secret", str(connection))
        self.sample.assert_not_called()
        preview = self.command("preview", ticket=ticket, key="one")
        self.assertTrue(preview["image"].startswith("data:image/jpeg;base64,"))
        self.sample.assert_called_once_with(f"rtsp://readonly:secret%40camera@{_HOST}/one/sub", preview=True)
        self.assertFalse(self.service.registry.exists())
        self.sample.reset_mock()
        listing = self.command("add", ticket=ticket, keys=["one"])
        self.assertEqual(self.sample.call_count, 2)
        self.assertNotIn("secret", str(listing))
        self.assertNotIn("/one/", str(listing))
        self.assertEqual(listing["version"], 1)
        device, = listing["devices"]
        channel, = device["channels"]
        self.assertTrue(channel["hasSub"])
        self.assertEqual(channel["codec"], "h265")
        self.assertNotIn("share", channel)
        self.sharing.apply.assert_called_once_with([])
        legacy, source = read_private(self.config)["sources"]
        self.assertEqual(legacy, _LEGACY)
        self.assertEqual(source["id"], channel["id"])
        self.assertEqual(source["cameraId"], source["id"])
        self.assertNotEqual(source["main"], source["sub"])
        for quality in ("main", "sub"):
            self.assertRegex(source[quality], r"^rtsp://127\.0\.0\.1:18563/[0-9a-f]{32}$")
        self.assertEqual(read_private(self.service.projection)["sources"], [source])
        for path in (self.config, self.service.projection):
            self.assertNotIn(_HOST, path.read_text())
            self.assertNotIn("secret", path.read_text())
        self.assertEqual(stat.S_IMODE(self.service.registry.stat().st_mode), 0o600)
        extension = self.connect(deviceId=device["id"])
        self.assertEqual([c["added"] for c in extension["channels"]], [True, False])
        self.sample.reset_mock()
        self.command("preview", ticket=extension["ticket"], key="one")
        self.sample.assert_called_once_with(source["sub"], preview=True)
        self.sample.reset_mock()
        expanded = self.command("add", ticket=extension["ticket"], keys=["two"])
        self.assertEqual(self.sample.call_count, 1)
        self.assertEqual(len(expanded["devices"][0]["channels"]), 2)
        self.assertEqual(read_private(self.config)["sources"][1], source)

    def test_ticket_is_session_bound_single_use_and_expires(self) -> None:
        """跨用户、清单版本错误、重复提交或超时均不能获得图像或改动登记。"""
        ticket = self.connect()["ticket"]
        for action, fields in (
            ("preview", {"key": "one", "session": "b" * 64}),
            ("add", {"keys": ["one"], "session": "b" * 64}),
            ("add", {"keys": ["one"], "version": 1}),
            ("add", {"keys": ["one", "one"]}),
            ("add", {"keys": ["unknown"]}),
        ):
            with self.subTest(action=action, fields=fields), self.assertRaises(DeviceError):
                self.command(action, ticket=ticket, **fields)
        self.sample.assert_not_called()
        self.assertFalse(self.service.registry.exists())
        self.command("add", ticket=ticket, keys=["one"])
        with self.assertRaises(DeviceError):
            self.command("add", ticket=ticket, keys=["one"])
        second = self.connect(host="192.168.72.45", kind="rtsp", main="rtsp://192.168.72.45/main")
        with patch.object(manager.time, "monotonic", return_value=manager.time.monotonic() + 301):
            self.service.check()
            with self.assertRaises(DeviceError):
                self.command("preview", ticket=second["ticket"], key="video")
        self.assertFalse(self.service.tickets)
        self.broker.check.assert_called_once()
        self.sharing.check.assert_called_once()

    def test_identity_conflicts_and_address_change(self) -> None:
        """拒绝错误设备、重复登记和身份变化，与原身份匹配的换址保留机位与历史关联。"""
        with self.assertRaises(DeviceError):
            self.connect(uuid="3ba89429-6933-41f0-a7b4-742da27238b4")
        device, = self.add("one")["devices"]
        before = read_private(self.config)
        with self.assertRaises(DeviceError):
            self.connect(host="192.168.72.40")
        with self.assertRaises(DeviceError):
            self.connect(deviceId="dev" + "0" * 16)
        with patch.object(client, "inspect_device", return_value={**recorder(_HOST), "identity": "other"}):
            with self.assertRaises(DeviceError):
                self.connect(deviceId=device["id"])
        changed = self.connect(host="192.168.72.40", deviceId=device["id"], password="replacement")
        after = self.command("add", ticket=changed["ticket"], keys=[])
        self.assertEqual(after["devices"][0]["host"], "192.168.72.40")
        self.assertEqual(read_private(self.config), before)
        self.assertNotIn("replacement", str(after))

    def test_rtsp_boundaries_duplicate_source_and_no_loopback(self) -> None:
        """手动端点仅允许同一台直连设备，默认端口的等价地址也不能重复登记。"""
        main = f"rtsp://{_HOST}/main"
        sub = f"rtsp://{_HOST}/sub"
        for override in (
            {"main": f"rtsp://{_BIND}/video"}, {"main": f"rtsp://{_OWN}/video"},
            {"main": "rtsp://192.168.72.255/main"}, {"main": "rtsp://127.0.0.1/main"},
            {"main": "rtsp://10.0.0.1/main"}, {"main": "rtsp://camera.local/main"},
            {"main": f"http://{_HOST}/main"}, {"main": f"rtsp://user:secret@{_HOST}/main"},
            {"sub": f"rtsp://{_READER}/sub"}, {"sub": f"rtsp://{_HOST}:554/main"},
            {"username": ""}, {"username": "user:name"}, {"password": "bad\nvalue"},
        ):
            with self.subTest(field=list(override)), self.assertRaises(DeviceError):
                self.command("connect", **{"kind": "rtsp", "main": main, **_ACCOUNT, **override})
        self.sample.assert_not_called()
        connected = self.command("connect", kind="rtsp", main=main, sub=sub, **_ACCOUNT)
        self.command("add", ticket=connected["ticket"], keys=["video"])
        self.inspect.assert_not_called()
        for uri in (f"rtsp://{_HOST}:554/main", sub):
            with self.assertRaises(DeviceError):
                self.command("connect", kind="rtsp", main=uri, **_ACCOUNT)

    def test_restricted_sharing_disable_enable_and_remove(self) -> None:
        """拒绝向上游回送，停用立即撤回共享，重新启用不恢复旧授权，删除只影响选中机位。"""
        a, b = self.add("one", "two")["devices"][0]["channels"]
        for reader in (_HOST, _BIND, _OWN, "192.168.72.0/24", "10.0.0.1"):
            with self.subTest(reader=reader), self.assertRaises(DeviceError):
                self.command("share", id=a["id"], reader=reader)
        result = self.command("share", id=a["id"], reader=_READER)
        public = result["devices"][0]["channels"][0]["share"]
        self.assertEqual(public["onvif"], f"http://{_BIND}:18100/onvif/device_service")
        entry, = self.sharing.apply.call_args.args[0]
        for codec in ("h264", "h265"):
            self.assertEqual(public[codec], f"rtsp://{_BIND}:18564/{a['id']}/{codec}")
            self.assertTrue(entry[codec].startswith("rtsp://127.0.0.1:18563/"))
        with self.assertRaises(DeviceError):
            self.command("connect", kind="rtsp", main=f"rtsp://{_READER}/main", **_ACCOUNT)
        disabled = self.command("disable", id=a["id"])["devices"][0]["channels"][0]
        self.assertEqual(disabled["status"], "disabled")
        self.assertNotIn("share", disabled)
        self.sharing.apply.assert_called_with([])
        self.assertFalse(read_private(self.config)["sources"][1]["enabled"])
        with self.assertRaises(DeviceError):
            self.command("share", id=a["id"], reader=_READER)
        enabled = self.command("enable", id=a["id"])["devices"][0]["channels"][0]
        self.assertNotIn("share", enabled)
        shared = self.command("share", id=b["id"], reader=_READER)["devices"][0]["channels"][1]
        self.assertNotIn("h265", shared["share"])
        self.command("share", id=b["id"], reader="")
        self.sharing.apply.assert_called_with([])
        remaining = self.command("remove", id=a["id"])
        self.assertEqual(remaining["devices"][0]["channels"], [b])
        self.assertEqual(self.command("remove", id=b["id"])["devices"], [])
        self.assertEqual(read_private(self.config)["sources"], [_LEGACY])
        self.assertEqual(read_private(self.service.registry)["devices"], [])

    def test_rollback_after_media_or_disk_failure(self) -> None:
        """失败时恢复原先的共享权限、权威记录和两份投影，错误信息不携带内部诊断。"""
        channel, = self.add("one")["devices"][0]["channels"]
        original = self.snapshot()
        self.sharing.apply.side_effect = [OSError("private diagnostic"), None]
        with self.assertRaises(DeviceError) as error:
            self.command("share", id=channel["id"], reader=_READER)
        self.assertEqual(error.exception.status, 503)
        self.assertNotIn("private", str(error.exception))
        self.assertEqual(self.snapshot(), original)
        self.sharing.apply.assert_called_with([])
        self.sharing.apply.side_effect = None

        def fail_config(path: Path, payload: dict, *args, **kwargs) -> None:
            """模拟前两份文件已写入、最后一份合并配置写入失败。"""
            if path == self.config and not payload["sources"][1]["enabled"]:
                raise OSError("private diagnostic")
            _write(path, payload, *args, **kwargs)

        with patch.object(manager, "_write", side_effect=fail_config), self.assertRaises(DeviceError):
            self.command("disable", id=channel["id"])
        self.assertEqual(self.snapshot(), original)
        self.assertTrue(self.broker.apply.call_args.args[0][0]["channels"][0]["enabled"])
        self.assertEqual(self.command("list")["version"], 1)

    def test_restore_and_stale_writer(self) -> None:
        """重启从私有登记恢复投影，旧进程不可覆盖更新版本，丢失登记时拒绝静默重置。"""
        before = self.add("two")
        channel, = before["devices"][0]["channels"]
        _write(self.config, {"accessKey": "a" * 48, "sources": [_LEGACY]})
        fresh = self.create_service()
        self.assertEqual(fresh.listing(), before)
        self.assertEqual(read_private(self.config)["sources"][1]["id"], channel["id"])
        fresh.handle({"action": "disable", "version": 1, "id": channel["id"]}, _SESSION)
        current = self.snapshot()
        with self.assertRaises(DeviceError) as error:
            self.command("remove", id=channel["id"])
        self.assertEqual(error.exception.status, 409)
        self.assertEqual(self.snapshot(), current)
        self.service.registry.unlink()
        with self.assertRaises(ValueError):
            self.create_service()

    def test_failed_inspection_and_media_never_register(self) -> None:
        """读取设备失败时限频，单路解码失败不会留下半批机位或临时共享。"""
        with patch.object(client, "inspect_device", side_effect=client.ClientError("授权失败")) as inspect:
            with self.assertRaises(client.ClientError):
                self.connect()
            with self.assertRaises(DeviceError) as error:
                self.connect()
            self.assertEqual(error.exception.status, 429)
            inspect.assert_called_once()
        self.sample.side_effect = [sample("/one/main"), sample("/one/sub"), media.MediaError("无画面")]
        ticket = self.connect(host="192.168.72.41")["ticket"]
        with self.assertRaises(media.MediaError):
            self.command("add", ticket=ticket, keys=["one", "two"])
        self.assertFalse(self.service.registry.exists())
        self.assertEqual(self.command("list")["devices"], [])
        self.sharing.apply.assert_not_called()
        self.broker.apply.assert_not_called()

    def test_capacity_and_busy_command_do_not_publish(self) -> None:
        """同店旧机位计入容量，忙碌期间拒绝重放写入，批量上限在拉流前检查。"""
        with self.service.lock, self.assertRaises(DeviceError) as error:
            self.connect()
        self.assertEqual(error.exception.status, 429)
        self.inspect.assert_not_called()
        connection = self.connect()
        with self.assertRaises(DeviceError):
            self.command("add", ticket=connection["ticket"], keys=[str(i) for i in range(9)])
        self.sample.assert_not_called()
        sources = [{**_LEGACY, "id": f"door{i}", "cameraId": f"entry{i}"} for i in range(64)]
        _write(self.config, {"accessKey": "a" * 48, "sources": sources})
        with self.assertRaises(DeviceError):
            self.command("add", ticket=connection["ticket"], keys=["one"])
        self.assertEqual(read_private(self.config)["sources"], sources)
        self.assertFalse(self.service.registry.exists())
        self.sharing.apply.assert_not_called()
        self.broker.apply.assert_not_called()
