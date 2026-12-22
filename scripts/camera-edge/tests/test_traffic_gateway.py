"""同源流式网关验收。真实本机 WebSocket、SQLite、I420 供帧，测试不需要摄像头或外部网络。"""

import asyncio
import json
import sqlite3
import time
import unittest
from contextlib import AsyncExitStack, closing
from dataclasses import replace
from datetime import UTC, datetime
from fractions import Fraction
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

if find_spec("aiortc") is None:
    raise unittest.SkipTest("网关测试使用完整监控环境")

import cv2
import numpy as np
from websockets.asyncio.client import ClientConnection, connect, unix_connect
from websockets.asyncio.server import unix_serve
from websockets.exceptions import InvalidStatus

from camera_edge.config import Channel, Settings
from camera_edge.service import Service
from monitor.access import Access
from monitor.bridge import Bridge
from monitor.live import Gateway
from tests.test_native import native_fixture
from tests.test_traffic_access import account_scope
from tests.test_traffic_monitor import _setup
from traffic.analysis import LiveAnalysis, serve_analysis
from traffic.frames import Sample
from traffic.types import Track

_ORIGIN = "http://127.0.0.1:37891"  # 合成回环站点，实际使用 Unix 套接字。
_TOKEN = "k" * 43  # 仅在临时库配对。


class GatewayTests(unittest.IsolatedAsyncioTestCase):
    """验证控制会话与媒体会话之间的绑定和独立撤权。"""

    async def asyncSetUp(self) -> None:
        """建立只批准第一路、不允许热度的配对。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        bridge = Bridge(_setup(root), root, root / "traffic.sqlite", ["a", "b"])
        self.socket = str(root / "live.sock")
        self.access = Access(bridge, root / "monitor.sock", root, _ORIGIN)
        self.cookie = "plazaMonitorLocal"
        self.proof = self.access.proof(["plazaMonitorLocal=" + _TOKEN])
        self.gateway = Gateway(self.access)
        db = root / "monitor.sqlite"
        self.conn = self.enterContext(closing(sqlite3.connect(db)))
        db.chmod(0o600)
        with self.conn:
            self.conn.execute("CREATE TABLE grants(token TEXT, shop TEXT, origin TEXT, binding TEXT, expires INTEGER)")
            binding = json.dumps({"shop": "store", "edgeShop": "sample", "gateway": "local", "socket": self.access.path,
                                      "channels": ["a"], "heat": False, "install": False})
            self.conn.execute("INSERT INTO grants VALUES(?,?,?,?,?)",
                              (self.proof, "store", _ORIGIN, binding, int(time.time() * 1000) + 60000))
        await self.enterAsyncContext(unix_serve(self.gateway.handle, self.socket, origins=[_ORIGIN], close_timeout=.3))
        self.addAsyncCleanup(self.gateway.close)
        await self.enterAsyncContext(self.gateway.watch_access())
        self.target = {"channel": "a", "version": bridge.plan.channels["a"].version, "id": "slot"}

    def connect(self, path: str = "live", token: str = _TOKEN, origin: str = _ORIGIN) -> connect:
        """模拟同源浏览器携带站点 Cookie，不提供脚本可见的权限字段。"""
        return unix_connect(self.socket, uri=_ORIGIN.replace("http:", "ws:") + "/api/monitor/" + path,
                            origin=origin, additional_headers={"Cookie": self.cookie + "=" + token})

    async def control(self) -> tuple[ClientConnection, str]:
        """通过内部命令换票并建立一条控制连接。"""
        _, reply = self.access.local(json.dumps({"op": "ticket", "proof": self.proof, "store": "store",
                                                      "shop": "sample", "gateway": "local"}).encode())
        if reply is None:
            self.fail("未能换票")
        control = await self.enterAsyncContext(self.connect())
        await control.send(json.dumps({"op": "auth", "ticket": reply.meta["ticket"]}))
        data = json.loads(await asyncio.wait_for(control.recv(), 2))
        self.assertEqual(data["op"], "ready")
        return control, data["id"]

    async def test_session_bound_media(self) -> None:
        """拒绝其他浏览器借用控制编号，撤权须同时清除已建立的媒体与控制会话。"""
        await self.enterAsyncContext(native_fixture(self.gateway.bridge.runtime, channels=("a",)))
        async with asyncio.timeout(5):
            control, key = await self.control()
            message = json.dumps(dict(op="media", control=key, **self.target))
            async with self.connect("media", "x" * 43) as other:
                await other.send(message)
                await other.wait_closed()
                self.assertEqual(other.close_code, 4403)
            async with self.connect("media") as media:
                await media.send(message)
                self.assertEqual(json.loads(await media.recv())["op"], "init")
                self.assertIn(b"ftyp", await media.recv())
                self.assertIn(b"moof", await media.recv())
                with self.conn:
                    self.conn.execute("DELETE FROM grants")
                await asyncio.gather(control.wait_closed(), media.wait_closed())
                self.assertEqual((control.close_code, media.close_code), (4401, 4401))
            await asyncio.gather(*self.gateway.hub.workers)
            self.assertEqual(self.gateway.hub.groups, {})

    async def test_lan_rtsp_shares_web_encoder(self) -> None:
        """局域网转发和网页共用一路。撤销独立授权后网页继续，换源不可继承旧授权。"""
        import io

        import av

        from monitor.lan_rtsp import _permitted, _send

        root = self.gateway.bridge.runtime
        await self.enterAsyncContext(native_fixture(root, channels=("a",)))
        with self.conn:
            self.conn.execute("CREATE TABLE monitor_bindings(origin TEXT, shop TEXT, id TEXT, binding TEXT)")
            self.conn.execute("INSERT INTO monitor_bindings SELECT origin,shop,'trial',binding FROM grants")
        grant = root / "grant.json"
        grant.touch(mode=0o600)
        grant.write_text(json.dumps({"binding": "trial", "sources": {"a": "old"}}))
        self.assertFalse(_permitted(self.gateway, grant, "a"))
        grant.write_text(json.dumps({"binding": "trial", "sources": {"a": "source-a"}}))
        self.assertFalse(_permitted(self.gateway, grant, "b"))
        self.assertTrue(_permitted(self.gateway, grant, "a"))
        incoming: asyncio.Future[tuple[asyncio.StreamReader, asyncio.StreamWriter]] = (
            asyncio.get_running_loop().create_future())
        path = root / "test.sock"
        await self.enterAsyncContext(await asyncio.start_unix_server(
            lambda reader, writer: incoming.set_result((reader, writer)), path=path))
        async with asyncio.timeout(6):
            _, key = await self.control()
            async with self.connect("media") as media:
                await media.send(json.dumps(dict(op="media", control=key, **self.target)))
                self.assertEqual(json.loads(await media.recv())["op"], "init")
                self.assertIn(b"ftyp", await media.recv())
                self.assertIn(b"moof", await media.recv())
                _, sender = await asyncio.open_unix_connection(path)
                reader, receiver = await incoming
                try:
                    async with asyncio.TaskGroup() as tasks:
                        relay = tasks.create_task(_send(self.gateway, grant, "a", sender))
                        data = await reader.readexactly(188)
                        self.assertEqual(len(self.gateway.hub.groups["a"]), 2)
                        self.assertEqual(len(self.gateway.hub.workers), 1)
                        grant.write_text(json.dumps({"binding": "other", "sources": {"a": "source-a"}}))
                        while not relay.done():
                            self.assertIn(b"moof", await media.recv())
                        await relay
                    sender.close()
                    data += await reader.read()
                    with av.open(io.BytesIO(data), format="mpegts") as container:
                        self.assertEqual(next(container.decode(video=0)).width, 1280)
                    self.assertEqual(len(self.gateway.hub.groups["a"]), 1)
                    self.assertIn(b"moof", await media.recv())
                finally:
                    sender.close()
                    receiver.close()

    async def test_jpeg_subscription(self) -> None:
        """真实 P0 长连接与浏览器媒体线路传递同帧框，普通画面和越权分析分开验证。

        :returns: 无。
        """
        bridge = self.gateway.bridge
        self.cookie = "plazaAccountLocal"
        account_scope(self.conn, self.proof, _ORIGIN, self.access.path, int(time.time()))
        with self.conn:
            self.conn.execute("UPDATE monitor_previews SET binding=json_set(binding,'$.analyze',json('true'))")
        service = Service(Settings(bridge.runtime, {"a": Channel("a", "source-a", 5, False, False)}, None),
                          bridge.runtime / "unused")
        path = bridge.runtime / "edge.sock"
        await self.enterAsyncContext(await asyncio.start_unix_server(service.handle, path=path))
        path.chmod(0o600)
        session = service.channels["a"]
        session.epoch = "first"
        live = LiveAnalysis(bridge.plan, home=bridge.runtime)
        self.enterContext(serve_analysis(bridge.runtime, live, bridge.authorized))

        def publish(seq: int) -> None:
            """从同一时钟更新两条独立订阅。

            :param seq: 本代序号。
            :returns: 无。
            """
            stamp = time.monotonic_ns()
            frame = Sample("a", "first", seq, Fraction(seq, 5), time.time(), stamp)
            pixels = bytes([245]) * (544 * 320 * 3)
            session.transition("online")
            session.latest = {
                "ok": True, "source_id": "source-a", "channel_id": "a", "epoch": "first", "seq": seq,
                "cursor": frame.cursor, "source_width": 1280, "source_height": 720, "width": 544, "height": 320,
                "length": len(pixels), "pixel_format": "bgr24", "fps": 5, "configured_fps": 5,
                "pts": seq, "time_base": [1, 5], "recv_mono_ns": stamp, "ready_mono_ns": stamp,
                "observed_utc": datetime.fromtimestamp(frame.utc, UTC).isoformat(),
            }, pixels
            session._notify()
            live.publish(frame, pixels, [Track(41, (136., 80., 408., 240.), .9)])

        async with asyncio.timeout(5):
            control, key = await self.control()
            publish(1)
            async with self.connect("media") as media:
                await media.send(json.dumps(dict(op="jpeg", control=key, active=True, analysis=True, **self.target)))
                first = await media.recv()
                assert isinstance(first, bytes)
                self.assertEqual(json.loads(bytes(first).split(b"\n", 1)[0])["cursor"], "first.1")
                publish(2)
                packet = await media.recv()
                assert isinstance(packet, bytes)
                line, jpeg = packet.split(b"\n", 1)
                header = json.loads(line)
                self.assertEqual(header["boxes"], [[.25, .25, .75, .75, 42]])
                self.assertEqual((header["cursor"], header["length"]), ("first.2", len(jpeg)))
                image = cv2.imdecode(np.frombuffer(jpeg, np.uint8), cv2.IMREAD_COLOR)
                assert image is not None
                self.assertLess(image[80, 20, 0], 20)
                self.assertGreater(image[80, 300, 0], 220)
                with self.conn:
                    self.conn.execute("DELETE FROM account_sessions")
                await asyncio.gather(control.wait_closed(), media.wait_closed())
                self.assertEqual(media.close_code, 4401)

    async def test_jpeg_denied(self) -> None:
        """无分析权限的普通配对不能直接切换成带框 JPEG 订阅。

        :returns: 无。
        """
        _, key = await self.control()
        async with asyncio.timeout(3), self.connect("media") as media:
            await media.send(json.dumps(dict(op="jpeg", control=key, active=True, analysis=True, **self.target)))
            await media.wait_closed()
            self.assertEqual(media.close_code, 4403)

    async def test_status_events_are_scoped(self) -> None:
        """P0 主动通知目录变化，其他机位不触发本账号的刷新，健康检查不访问配对库。"""
        runtime = self.gateway.bridge.runtime
        rows = {key: Channel(key, "source-" + key, 5, False, False) for key in "ab"}
        service = Service(Settings(runtime, rows, None), runtime / "unused")
        path = runtime / "edge.sock"
        await self.enterAsyncContext(await asyncio.start_unix_server(service.handle, path=path))
        path.chmod(0o600)
        refreshed = asyncio.Event()
        receive = self.gateway._refresh

        async def record(status: dict[str, object]) -> None:
            """在真实快照处理完成后通知测试任务，避免依赖睡眠或定时重查。

            :param status: 采集端变更快照。
            """
            await receive(status)
            refreshed.set()

        with patch.object(self.gateway, "_refresh", record):
            async with asyncio.timeout(4):
                control, _ = await self.control()
                await refreshed.wait()
                for key in "ba":
                    refreshed.clear()
                    session = service.channels[key]
                    session.last, session.epoch = time.monotonic(), "first"
                    session.latest = ({"source_width": 1280, "source_height": 720}, b"frame")
                    session.transition("online")
                    session._notify()
                    await refreshed.wait()
                self.assertEqual(json.loads(await control.recv()), {"op": "refresh"})
                # 未授权的 b 不能再产生第二条刷新。
                with self.assertRaises(TimeoutError):
                    await asyncio.wait_for(control.recv(), .05)
                assert self.access.db is not None
                sql: list[str] = []
                self.access.db.set_trace_callback(sql.append)
                await self.gateway.poll()
                self.assertFalse(sql)
                service.channels["a"].transition("stalled")
                self.assertEqual(json.loads(await control.recv()), {"op": "refresh"})
                await control.close()
                service.stop.set()

    async def test_account_revocation(self) -> None:
        """同源工作台登录可预览，续期不断开，删除终端后真实控制和媒体通道一同关闭。"""
        self.cookie = "plazaAccountLocal"
        account_scope(self.conn, self.proof, _ORIGIN, self.access.path, int(time.time()))
        async with asyncio.timeout(5), native_fixture(self.gateway.bridge.runtime, channels=("a",)):
            control, key = await self.control()
            async with self.connect("media") as media:
                await media.send(json.dumps(dict(op="media", control=key, **self.target)))
                self.assertEqual(json.loads(await media.recv())["op"], "init")
                with self.conn:
                    self.conn.execute("UPDATE account_sessions SET expires=expires+60000")
                self.assertIn(b"ftyp", await media.recv())
                self.assertIn(b"moof", await media.recv())
                with self.conn:
                    self.conn.execute("DELETE FROM account_sessions")
                await asyncio.gather(control.wait_closed(), media.wait_closed())
                self.assertEqual((control.close_code, media.close_code), (4401, 4401))
            await asyncio.gather(*self.gateway.hub.workers)
            self.assertFalse(self.gateway.hub.groups)

    async def test_tracks_over_real_websockets(self) -> None:
        """真实媒体先发、分析后到，校验实测映射、失效通知以及 WAL 提交自动撤权。"""
        self.cookie = "plazaAccountLocal"
        self.conn.execute("PRAGMA journal_mode=WAL")
        account_scope(self.conn, self.proof, _ORIGIN, self.access.path, int(time.time()))
        with self.conn:
            self.conn.execute("UPDATE monitor_previews SET binding=json_set(binding,'$.analyze',json('true'))")
        bridge = self.gateway.bridge
        live = LiveAnalysis(bridge.plan, home=bridge.runtime)
        self.enterContext(serve_analysis(bridge.runtime, live, bridge.authorized))
        async with asyncio.timeout(5), native_fixture(bridge.runtime, channels=("a",)):
            control, key = await self.control()
            # 实际的原画幅订阅稍后才建立，先到的标框请求应等待媒体绑定。
            await control.send(json.dumps(dict(self.target, op="tracks", id="layer", stream="slot")))
            async with self.connect("media") as media:
                await media.send(json.dumps(dict(op="media", control=key, **self.target)))
                self.assertEqual(json.loads(await media.recv())["op"], "init")
                self.assertIn(b"ftyp", await media.recv())
                self.assertIn(b"moof", await media.recv())
                clock = bridge.timelines.get((key, "slot", self.proof, "a"))
                assert clock is not None
                epoch, pts, stamp, received = clock.entries[-1]
                async with self.gateway.observations.watch("a", epoch) as probe:
                    self.assertIsNone(await probe.get())
                    frame = Sample("a", epoch, 1, pts, time.time(), received)
                    live.publish(frame, bytes(544 * 320 * 3), [Track(41, (136., 80., 408., 240.), .9)])
                    reply = json.loads(await control.recv())
                    self.assertEqual((reply["op"], reply["id"]), ("tracks", "layer"))
                    packet = reply["tracks"]
                    self.assertEqual((packet["stamp"], packet["mode"]), (stamp, "mse"))
                    self.assertEqual(packet["boxes"], [[.25, .25, .75, .75, 42]])
                    self.assertEqual(len(live._leases["a"].streams), 1)
                live.cut("a")
                self.assertIsNone(json.loads(await control.recv())["tracks"])
                with self.conn:
                    self.conn.execute("UPDATE monitor_previews SET binding=json_remove(binding,'$.analyze')")
                await asyncio.gather(control.wait_closed(), media.wait_closed())
                self.assertEqual((control.close_code, media.close_code), (4401, 4401))
            await asyncio.gather(*self.gateway.hub.workers)
            self.assertFalse(self.gateway.hub.groups)

    async def test_encoder_capacity(self) -> None:
        """四路合成画面占满共享编码器，第五路两种协议均报告额度不足，释放后可重新订阅。"""
        def background() -> bool:
            """前四路均为其他页面的非焦点画面。"""
            return False

        bridge, hub = self.gateway.bridge, self.gateway.hub
        async with asyncio.timeout(8), native_fixture(bridge.runtime, channels=tuple("abcde")):
            control, key = await self.control()
            async with AsyncExitStack() as viewers:
                for name in "bcde":
                    source = replace(bridge.plan.channels["b"], key=name, source="source-" + name)
                    viewer = await viewers.enter_async_context(hub.watch(source, False, background))
                    self.assertTrue((await viewer.next()).key)
                await control.send(json.dumps(dict(op="offer", sdp="", **self.target)))
                self.assertEqual(json.loads(await control.recv())["reason"], "overload")
                async with self.connect("media") as media:
                    await media.send(json.dumps({**self.target, "op": "media", "id": "mse", "control": key}))
                    await media.wait_closed()
                    self.assertEqual(media.close_code, 4429)
            await asyncio.gather(*hub.workers)
            async with self.connect("media") as recovered:
                await recovered.send(json.dumps({**self.target, "op": "media", "id": "retry", "control": key}))
                self.assertEqual(json.loads(await recovered.recv())["op"], "init")
                await control.send(json.dumps({"op": "close", "id": "retry"}))
            await asyncio.gather(*hub.workers)

    async def test_scope_and_version(self) -> None:
        """拒绝跨站点、未授权机位、热度越权和过期版本。"""
        with self.assertRaises(InvalidStatus):
            async with self.connect(origin="https://invalid.example"):
                self.fail("不允许其他入口")
        async with asyncio.timeout(5):
            control, _ = await self.control()
            await control.send(json.dumps({**self.target, "op": "offer", "sdp": "", "version": "old"}))
            self.assertEqual(json.loads(await control.recv())["reason"], "changed")
            await control.send(json.dumps(dict(op="heat", metric="dwell", period="5m", **self.target)))
            await control.wait_closed()
            self.assertEqual(control.close_code, 4403)
            another, _ = await self.control()
            await another.send(json.dumps({**self.target, "op": "offer", "sdp": "", "channel": "b"}))
            await another.wait_closed()
            self.assertEqual(another.close_code, 4403)
            self.assertFalse(self.gateway.hub.groups)
