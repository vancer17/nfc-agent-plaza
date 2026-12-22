"""通过私有目录、本机控制协议和模拟授权失败测试边缘监督与容量边界。"""

import asyncio
import json
import tempfile
import unittest
from contextlib import aclosing
from pathlib import Path
from time import monotonic, monotonic_ns
from unittest.mock import Mock

from camera_edge import sample_frames, status_updates
from camera_edge.config import (
    Channel,
    bind,
    binding,
    inspect_bindings,
    load_settings,
    read_private,
)
from camera_edge.policy import Budget, capacity, cpu_percent
from camera_edge.service import Service


def write(path: Path, data: object) -> Path:
    """在临时目录写入只有当前用户可读写的合成配置。"""
    path.write_text(json.dumps(data))
    path.chmod(0o600)
    return path


class ControlTests(unittest.IsolatedAsyncioTestCase):
    """验证真实授权文件的创建、替换、拒绝、撤销和运行状态。"""

    def setUp(self) -> None:
        """注册两个虚拟通道，不引入设备或外网依赖。"""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.rows = [{"id": "door", "source_id": "camera-a"}, {"id": "area", "source_id": "camera-b"}]
        self.file = write(self.home / "edge.json", {"channels": self.rows})
        self.settings = load_settings(self.home)
        self.candidate = write(self.home / "in.json", {"kind": "rtsp", "url": "rtsp://127.0.0.1/fake"})

    def test_binding_and_revoke(self) -> None:
        """重复绑定、重复取流、未知通道和凭据文件权限均受控。"""
        bind(self.settings, "door", self.candidate, False)
        saved = binding(self.settings, "door")
        self.assertEqual(read_private(saved), read_private(self.candidate))
        with self.assertRaises(FileExistsError):
            bind(self.settings, "door", self.candidate, False)
        with self.assertRaises(ValueError):
            bind(self.settings, "area", self.candidate, False)
        with self.assertRaises(ValueError):
            bind(self.settings, "../escape", self.candidate, False)
        other = binding(self.settings, "area")
        write(other, read_private(saved))
        self.assertEqual({s.state for s in inspect_bindings(self.settings).values()}, {"duplicate"})
        other.unlink()
        before = inspect_bindings(self.settings)
        self.assertEqual(before["door"].state, "bound")
        self.assertNotIn("rtsp://", repr(before))
        saved.chmod(0o644)
        self.assertEqual(inspect_bindings(self.settings)["door"].state, "invalid")
        saved.unlink()
        saved.symlink_to(self.candidate)
        self.assertEqual(inspect_bindings(self.settings)["door"].state, "invalid")
        saved.unlink()
        self.assertEqual(inspect_bindings(self.settings)["door"].state, "unbound")

    def test_schema_and_permissions(self) -> None:
        """拒绝布尔帧率、重复通道、隐式录像、未知设置与非独占配置。"""
        for data in [
            {"channels": self.rows * 2},
            {"channels": [dict(self.rows[0], fps=True)]},
            {"channels": [dict(self.rows[0], fps=11)]},
            {"channels": [dict(self.rows[0], archive=True)]},
            {"channels": [dict(self.rows[0], url="rtsp://127.0.0.1/")]},
            {"channels": self.rows, "archive": {}},
        ]:
            with self.assertRaises(ValueError):
                load_settings(write(self.file, data).parent)
        self.file.write_text('{"channels":[],"channels":[]}')
        with self.assertRaises(ValueError):
            read_private(self.file)
        self.home.chmod(0o755)
        write(self.file, {"channels": self.rows})
        with self.assertRaises(ValueError):
            load_settings(self.home)

    async def test_denied_latches_until_replaced(self) -> None:
        """一次明确拒绝后不能循环登录，更新绑定才开启下一次授权。"""
        attempts = 0

        async def reject(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
            """模拟显式登记的 ONVIF 端点拒绝访问。"""
            nonlocal attempts
            await reader.readuntil(b"\r\n\r\n")
            attempts += 1
            writer.write(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
            await writer.drain()
            writer.close()

        async with await asyncio.start_server(reject, "127.0.0.1", 0) as server:
            port = server.sockets[0].getsockname()[1]
            write(self.candidate, {"kind": "onvif", "url": f"http://127.0.0.1:{port}/media", "profile": "test"})
            control = Service(self.settings, Path("unused"))
            for index in (1, 2):
                bind(self.settings, "door", self.candidate, index == 2)
                await control.sync()
                await control.sync()
                await asyncio.wait_for(control.tasks["door"], 5)
                await control.sync()
                self.assertEqual(attempts, index)
                self.assertEqual(control.channels["door"].state, "auth_required")
                self.assertEqual(control.channels["area"].state, "unbound")
                self.assertNotIn("127.0.0.1", json.dumps(control.query({"channel": ""})[0]))
            binding(self.settings, "door").unlink()
            await control.sync()
            await control.sync()
            self.assertEqual(control.channels["door"].state, "unbound")

    async def test_status_subscription(self) -> None:
        """同一连接从无源到在线。连续帧不重发目录，帧过期、恢复和停机各自触发一次。"""
        service = Service(self.settings, Path("unused"))
        session = service.channels["door"]
        server = await asyncio.start_unix_server(service.handle, path=self.home / "edge.sock")
        source = status_updates(self.home)
        async with server, asyncio.timeout(3), aclosing(source):
            first = (await anext(source))["door"]
            assert isinstance(first, dict)
            self.assertEqual(first["state"], "unbound")
            session.last = monotonic()
            session.latest = ({"source_width": 1280, "source_height": 720}, b"frame")
            session.transition("online")
            session._notify()
            online = (await anext(source))["door"]
            assert isinstance(online, dict)
            self.assertEqual(online["state"], "online")
            session.last = monotonic()
            session._notify()
            expired = (await anext(source))["door"]
            assert isinstance(expired, dict)
            self.assertGreater(expired["last_frame_ms"], 1000)
            session.last = monotonic()
            session._notify()
            recovered = (await anext(source))["door"]
            assert isinstance(recovered, dict)
            self.assertLess(recovered["last_frame_ms"], 1000)
            service.stop.set()
            with self.assertRaises(ConnectionError):
                await anext(source)
            self.assertFalse(session.status_listeners)

    async def test_source_subscription(self) -> None:
        """真实抽样连接必须绑定机位、来源和尺寸。验证慢端不影响新读者，撤销立即退订。

        :returns: 无。
        """
        service = Service(self.settings, Path("unused"))
        session = service.channels["door"]
        path = self.home / "edge.sock"
        server = await asyncio.start_unix_server(service.handle, path=path)
        path.chmod(0o600)
        pixels = bytes(1280 * 720 * 3)
        session.epoch = "epoch"
        session.transition("online")

        def publish(seq: int) -> None:
            """触发同尺寸抽样就绪事件。

            :param seq: 本代单调序号。
            :returns: 无。
            """
            session.source_pixels = pixels
            session.latest = ({
                "ok": True, "epoch": "epoch", "seq": seq, "cursor": f"epoch.{seq}",
                "channel_id": "door", "source_id": "camera-a", "pixel_format": "bgr24",
                "source_width": 1280, "source_height": 720, "recv_mono_ns": monotonic_ns(),
            }, b"unused")
            session._notify()

        publish(1)
        async with server, asyncio.timeout(4):
            for source, size in (("camera-b", (1280, 720)), ("camera-a", (640, 360))):
                with self.assertRaises(OSError):
                    await anext(sample_frames(self.home, "door", source, size, native=True))
            reader, slow = await asyncio.open_unix_connection(path, limit=1024)
            try:
                slow.write(json.dumps({"op": "subscribe", "channel_id": "door", "source_id": "camera-a",
                                           "source_width": 1280, "source_height": 720, "format": "native", "after": ""}).encode()
                           + b"\n")
                self.assertEqual(json.loads(await reader.readline())["seq"], 1)
                source_frames = sample_frames(self.home, "door", "camera-a", (1280, 720), native=True)
                async with aclosing(source_frames):
                    self.assertEqual((await anext(source_frames))[0]["seq"], 1)
                    publish(2)
                    meta, image = await anext(source_frames)
                    self.assertEqual((meta["seq"], len(image)), (2, len(pixels)))
                    session.transition("revoked")
                    with self.assertRaises(OSError):
                        await anext(source_frames)
                await reader.read()
                self.assertEqual(session.source_subscribers, 0)
            finally:
                slow.close()

    def test_snapshot_freshness(self) -> None:
        """慢订阅方不能取到相同游标、过期帧或已撤销的帧。"""
        session = Service(self.settings, Path("unused")).channels["area"]
        session.state = "online"
        session.latest = ({"ok": True, "cursor": "a.1", "recv_mono_ns": monotonic_ns()}, b"image")
        self.assertEqual(session.snapshot("")[1], b"image")
        self.assertEqual(session.snapshot("a.1"), ({"ok": False, "reason": "unchanged"}, b""))
        session.latest[0]["recv_mono_ns"] = monotonic_ns() - 1_000_000_001
        for after in ("", "a.1"):
            self.assertEqual(session.snapshot(after), ({"ok": False, "reason": "unavailable"}, b""))
        session.transition("revoked")
        self.assertIsNone(session.latest)

    async def test_worker_eof(self) -> None:
        """工作管道关闭时立即退出在线状态，解码端过龄事件与预热拒收分开统计。"""
        session = Service(self.settings, Path("unused")).channels["area"]
        session.state = "online"
        session.last = monotonic()
        session.latest = ({"cursor": "a.1", "recv_mono_ns": monotonic_ns()}, b"image")
        proc = Mock(spec=asyncio.subprocess.Process)
        proc.stdout = asyncio.StreamReader()
        proc.stdout.feed_data(b'{"event":"stale"}\n')
        proc.stdout.feed_eof()
        with self.assertRaises(OSError):
            await session._receive(proc)
        self.assertEqual(session.state, "retrying")
        self.assertEqual(session.error, "worker_lost")
        self.assertEqual(session.stats["stale"], 1)
        self.assertEqual(session.stats["rejected"], 0)
        self.assertIsNone(session.latest)

    async def test_clear_active_binding(self) -> None:
        """撤销的同一轮即停止交付并清除上一代统计，不等待异步清理完成。"""
        control = Service(self.settings, Path("unused"))
        bind(self.settings, "door", self.candidate, False)
        control.access = inspect_bindings(self.settings)
        control.tasks["door"] = asyncio.create_task(asyncio.sleep(60))
        session = control.channels["door"]
        session.state, session.kind, session.epoch = "online", "rtsp", "old"
        session.seq, session.first_ms, session.last = 42, 120, monotonic()
        session.stats["frames"] = 42
        session.latest = ({"cursor": "old.42", "recv_mono_ns": monotonic_ns()}, b"image")
        session.ages.append((session.last - 6, 10.0))
        self.assertIsNone(session.status()["age_p95_ms"])
        session.ages.append((session.last, 15.0))
        self.assertEqual(session.status()["age_p95_ms"], 15.0)
        binding(self.settings, "door").unlink()
        await control.sync()
        self.assertEqual(session.state, "revoked")
        self.assertEqual(session.snapshot("")[1], b"")
        info = session.status()
        self.assertEqual((info["epoch"], info["seq"], info["kind"]), ("", 0, ""))
        for name in ("age_p95_ms", "last_frame_ms", "first_ms"):
            self.assertIsNone(info[name])
        self.assertEqual(session.stats["frames"], 42)
        await asyncio.gather(*control.retiring.values(), return_exceptions=True)
        await control.sync()
        self.assertEqual(session.state, "unbound")


class BudgetTests(unittest.TestCase):
    """确认降档时序、入口优先级和容量估算的适用界限。"""

    def test_pressure_hysteresis(self) -> None:
        """短时高峰不触发降档，连续过载优先保入口，恢复逐档执行。"""
        budget = Budget()
        door = Channel("door", "a", 10, True, False)
        area = Channel("area", "b", 5, False, False)
        for _ in range(5):
            budget.update(80, 0)
        self.assertEqual(budget.rate(area), 5)
        budget.update(80, 0)
        self.assertEqual((budget.rate(door), budget.rate(area)), (10, 2))
        for _ in range(6):
            budget.update(40, 501)
        self.assertEqual((budget.rate(door), budget.rate(area)), (5, 1))
        for _ in range(60):
            budget.update(50, 10)
        self.assertEqual(budget.level, 1)
        for _ in range(60):
            budget.update(50, 10)
        self.assertEqual(budget.level, 0)

    def test_capacity_is_scoped(self) -> None:
        """未标定机器不能套用开发机路数，预算不足时不得建议抢占业务。"""
        self.assertTrue(capacity("other", 12, 50)["requires_calibration"])
        self.assertEqual(capacity("i5-12490F", 12, 75)["systemd_quota_pct"], 0)
        self.assertEqual(capacity("i5-12490F", 12, 50)["reference_detection_limits"],
                         {"720p10_5": 10, "1296p20_5": 6, "720p10_10": 5})
        self.assertEqual(cpu_percent((200, 140), (300, 180)), 60)
