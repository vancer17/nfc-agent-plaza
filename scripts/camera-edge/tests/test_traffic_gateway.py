"""同源流式网关验收。真实本机 WebSocket、SQLite、I420 供帧，测试不需要摄像头或外部网络。"""

import asyncio
import json
import sqlite3
import time
import unittest
from contextlib import AsyncExitStack, closing
from dataclasses import replace
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

if find_spec("aiortc") is None:
    raise unittest.SkipTest("网关测试使用完整监控环境")

from websockets.asyncio.client import ClientConnection, connect, unix_connect
from websockets.asyncio.server import unix_serve
from websockets.exceptions import InvalidStatus

from monitor.access import Access
from monitor.bridge import Bridge
from monitor.live import Gateway
from tests.test_native import native_fixture
from tests.test_traffic_access import account_scope
from tests.test_traffic_monitor import _setup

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
                await self.gateway.poll()
                with self.conn:
                    self.conn.execute("DELETE FROM grants")
                await self.gateway.poll()
                await asyncio.gather(control.wait_closed(), media.wait_closed())
                self.assertEqual((control.close_code, media.close_code), (4401, 4401))
            await asyncio.gather(*self.gateway.hub.workers)
            self.assertEqual(self.gateway.hub.groups, {})

    async def test_account_revocation(self) -> None:
        """同源工作台登录可预览，续期不断开，删除终端后真实控制和媒体通道一同关闭。"""
        self.cookie = "plazaAccountLocal"
        account_scope(self.conn, self.proof, _ORIGIN, self.access.path, int(time.time()))
        async with asyncio.timeout(5), native_fixture(self.gateway.bridge.runtime, channels=("a",)):
            control, key = await self.control()
            async with self.connect("media") as media:
                await media.send(json.dumps(dict(op="media", control=key, **self.target)))
                self.assertEqual(json.loads(await media.recv())["op"], "init")
                await self.gateway.poll()
                with self.conn:
                    self.conn.execute("UPDATE account_sessions SET expires=expires+60000")
                await self.gateway.poll()
                self.assertIn(b"ftyp", await media.recv())
                self.assertIn(b"moof", await media.recv())
                with self.conn:
                    self.conn.execute("DELETE FROM account_sessions")
                await self.gateway.poll()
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
