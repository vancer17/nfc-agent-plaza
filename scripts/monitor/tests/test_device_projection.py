"""标准摄像头投影的离线测试。临时站点和回环 URL 均为虚构数据。"""

import fcntl
import json
import os
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts.monitor.capture import service
from scripts.monitor.live import encoder
from scripts.monitor.site_config import _write, merge_devices, monitor_lock, render


def device(number: int) -> dict:
    """标准机位只暴露回环代理的随机路径，不把真实地址写入投影。"""
    name = f"cam{number:016x}"
    return {
        "id": name, "cameraId": name, "shopId": "store", "enabled": True, "label": f"通道 {number}",
        "main": f"rtsp://127.0.0.1:18563/{number:032x}",
        "sub": f"rtsp://127.0.0.1:18563/{number + 100:032x}",
    }


class ProjectionTests(unittest.TestCase):
    """覆盖空站点、存量小米机位、投影替换和并发写入。"""

    def setUp(self) -> None:
        """在独立临时目录构造一个没有小米设备的站点。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = self.root / "config.yml"
        self.runtime = self.root / "runtime"
        self.directory = self.runtime / "data/monitor"
        self.site = {
            "version": 1, "shopId": "store",
            "capture": {"channels": {}}, "relay": {"port": 29554},
        }

    def render(self, **kwargs) -> dict:
        """用实际统一配置渲染器读写临时站点。"""
        self.config.write_text(json.dumps({"monitor": {"site": self.site}}))
        return render(None, self.runtime, runtime_config=self.config, **kwargs)

    def test_empty_site_waits_without_gateway(self) -> None:
        """空站点可直接预检和重建，不发起小米设备核验或采流。"""
        self.assertEqual(self.render(check_only=True), {"checked": 0, "files": []})
        self.assertFalse(self.runtime.exists())
        self.render()
        path = self.directory / "config.json"
        before = service.read_private(path)
        self.assertEqual(before["sources"], [])
        self.assertEqual(encoder.channels(self.runtime / "encoder.json"), [])
        self.assertEqual(service.routes(self.runtime / "capture"), {})
        self.render()
        self.assertEqual(service.read_private(path), before)
        args = ["capture", "--config", str(self.runtime / "capture"), "--gateway", "missing"]
        with (
            patch("sys.argv", args),
            patch.object(service.signal, "signal"),
            patch.object(service.os, "umask"),
            patch.object(service.threading, "Event") as stop,
            patch.object(service, "check_gateway") as gateway,
        ):
            service.main()
            stop.return_value.wait.assert_called_once_with()
            gateway.assert_not_called()

    def test_merge_preserves_legacy_source_and_empty_private_identity(self) -> None:
        """添加、禁用和删除标准机位均保留站点密钥与小米历史路径。"""
        state = self.root / "identity"
        self.render(private_state=state)
        path = self.directory / "config.json"
        key = service.read_private(path)["accessKey"]
        first = {**device(1), "enabled": False}
        first.pop("sub")
        _write(self.directory / "devices.json", {"shopId": "store", "sources": [first]})
        self.render(private_state=state)
        self.assertEqual(service.read_private(path), {"accessKey": key, "sources": [first]})
        self.site["capture"]["channels"]["door"] = {
            "port": 28555, "mac": "02:00:00:00:00:02", "fps": 20,
        }
        self.render(private_state=state)
        base = service.read_private(path)
        legacy = base["sources"][0]
        self.assertEqual(legacy["id"], "door")
        # 无持久目录的旧站点也能从运行材料恢复，标准机位无须小米授权。
        _write(self.directory / "devices.json", {"shopId": "store", "sources": [device(2)]})
        self.render()
        self.assertEqual(service.read_private(path), {"accessKey": key, "sources": [legacy, device(2)]})
        updated = merge_devices(base, {"shopId": "store", "sources": []}, "store")
        self.assertEqual(updated, {"accessKey": key, "sources": [legacy]})
        self.assertEqual(base["sources"], [legacy, first])

    def test_reject_invalid_projection_before_writing(self) -> None:
        """拒绝跨店、重复身份、非回环地址和额外敏感字段，保留原有运行配置。"""
        self.render()
        path = self.directory / "config.json"
        before = path.read_bytes()
        for item in (
            {"id": "door"}, {"cameraId": "door"}, {"enabled": 1}, {"shopId": "other"},
            {"main": "rtsp://192.168.1.1/stream"}, {"sub": device(1)["main"]},
            {"main": device(1)["main"] + "?password=test"}, {"token": "private"},
            {"label": "rtsp://example"}, {"label": "😀" * 17},
        ):
            with self.subTest(field=list(item)), self.assertRaises(ValueError):
                _write(self.directory / "devices.json", {"shopId": "store", "sources": [{**device(1), **item}]})
                self.render()
        self.assertEqual(path.read_bytes(), before)
        with self.assertRaises(ValueError):
            merge_devices({"sources": []}, {"shopId": "other", "sources": []}, "store")
        with self.assertRaises(ValueError):
            merge_devices({"sources": []}, {"shopId": "store", "sources": [device(1), device(1)]}, "store")

    def test_legacy_camera_with_similar_name_survives_render_and_merge(self) -> None:
        """自定义机位名恰好匹配动态编号时，恢复与重渲染依旧保留小米身份和原路径。"""
        name = device(1)["id"]
        self.site["capture"]["channels"][name] = {
            "port": 28555, "mac": "02:00:00:00:00:02", "fps": 20,
        }
        self.render()
        path = self.directory / "config.json"
        base = service.read_private(path)
        self.assertEqual(base["sources"][0]["id"], name)
        projection = {"shopId": "store", "sources": [device(2)]}
        _write(self.directory / "devices.json", projection)
        self.render()
        merged = service.read_private(path)
        self.assertEqual(merged, merge_devices(base, projection, "store"))
        self.assertEqual(merged["sources"][0], base["sources"][0])
        self.assertEqual(merge_devices(merged, {"shopId": "store", "sources": []}, "store"), base)
        with self.assertRaises(ValueError):
            merge_devices(merged, {"shopId": "store", "sources": [device(1)]}, "store")

    def test_capacity_counts_all_channels_and_keeps_private_limit(self) -> None:
        """64 路双码流在默认上限内，加入现有小米通道后仍受单店容量限制。"""
        projection = {"shopId": "store", "sources": [{**device(i), "label": "店" * 32} for i in range(64)]}
        _write(self.directory / "devices.json", projection)
        self.render()
        self.assertEqual(service.read_private(self.directory / "config.json")["sources"], projection["sources"])
        with self.assertRaises(ValueError):
            merge_devices({"sources": [{"id": "door", "shopId": "store"}]}, projection, "store")
        path = self.root / "registry.json"
        large = {"data": "a" * 65536}
        _write(path, large, limit=131072)
        self.assertEqual(service.read_private(path, limit=131072), large)
        with self.assertRaises(ValueError):
            service.read_private(path)
        with self.assertRaises(ValueError):
            _write(path, large)

    def test_lock_survives_file_replacement(self) -> None:
        """运行文件原子替换不会释放目录锁，退出上下文后另一写者可立即进入。"""
        with monitor_lock(self.directory):
            _write(self.directory / "config.json", {"sources": []})
            descriptor = os.open(self.directory, os.O_RDONLY | os.O_DIRECTORY)
            self.addCleanup(os.close, descriptor)
            with self.assertRaises(BlockingIOError):
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
        fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
