"""设备运维的离线回归。真实私有文件、监督器和 SQLite 配对库均位于临时目录，不启动网关或访问设备。"""

import asyncio
import json
import sqlite3
import time
import unittest
from contextlib import closing
from hashlib import sha256
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

from camera_edge.config import (
    bind,
    binding,
    inspect_bindings,
    load_settings,
    read_private,
)
from camera_edge.operations import operate, prepare, public_state, read_state
from camera_edge.service import Service
from tests.test_service import write


class _Fixture(unittest.IsolatedAsyncioTestCase):
    """两路虚拟机位，仅第一路使用合成候选。Web 端只能获得公开版本号。"""

    def setUp(self) -> None:
        """提供与真实登记流程相同的目录权限、来源文件和表单参数。"""
        self.home = Path(self.enterContext(TemporaryDirectory()))
        self.channels = [{"id": key, "source_id": "camera-" + key} for key in ("a", "b")]
        write(self.home / "edge.json", {"channels": self.channels})
        self.settings = load_settings(self.home)
        self.candidate = write(self.home / "candidate.json", {"kind": "rtsp", "url": "rtsp://127.0.0.1/synthetic"})
        self.target = binding(self.settings, "a")
        self.pending = self.home / "a.pending.json"

    def revision(self) -> str:
        """从设备列表投影读取操作前置条件，不绕过文件修订检查。"""
        device = public_state(self.home, "a", {})["device"]
        if not isinstance(device, dict) or not isinstance(device.get("revision"), str):
            self.fail("缺少设备操作版本")
        return str(device["revision"])

    def apply(self, action: str, code: str = "") -> None:
        """以当前版本执行一条运维指令。"""
        operate(self.home, "a", "camera-a", action, self.revision(), code)


class OperationsTest(_Fixture):
    """本机设备绑定、重连、分析与停用的文件状态和监督任务。"""

    def test_install_and_remove(self) -> None:
        """接入码仅能使用一次，解绑同时销毁候选和策略，但保留预登记机位。"""
        original = self.revision()
        code = prepare(self.settings, "a", self.candidate)
        self.assertNotIn(code, self.pending.read_text())
        self.assertNotIn("rtsp://", self.pending.read_text())
        self.assertFalse(self.target.exists())
        self.apply("activate", code)
        self.assertNotEqual(self.revision(), original)
        self.assertEqual(read_private(self.target), read_private(self.candidate))
        self.assertEqual(inspect_bindings(self.settings)["a"].state, "bound")
        self.assertFalse(self.pending.exists())
        with self.assertRaises((ValueError, FileNotFoundError)):
            self.apply("activate", code)
        with self.assertRaises(ValueError):
            prepare(self.settings, "a", self.target)
        self.apply("disable")
        pending = prepare(self.settings, "a", self.candidate)
        self.apply("remove")
        self.assertEqual(inspect_bindings(self.settings)["a"].state, "unbound")
        self.assertFalse(self.pending.exists())
        self.assertFalse((self.home / "a.operation.json").exists())
        self.assertTrue(self.candidate.exists())
        with self.assertRaises((ValueError, FileNotFoundError)):
            self.apply("activate", pending)
        self.apply("activate", prepare(self.settings, "a", self.candidate))
        self.assertTrue(read_state(self.home, "a").analysis)

    def test_reject_invalid_codes_and_changed_candidates(self) -> None:
        """新码使旧码失效，过期及签发后替换来源时拒绝接入。"""
        first = prepare(self.settings, "a", self.candidate)
        second = prepare(self.settings, "a", self.candidate)
        for code in ("", first, second[:-1] + "!"):
            with self.assertRaises(ValueError):
                self.apply("activate", code)
        pending = read_private(self.pending)
        self.assertAlmostEqual(float(str(pending["expires"])) - time.time(), 300, delta=2)
        write(self.pending, dict(pending, expires=time.time() - 1))
        with self.assertRaises(ValueError):
            self.apply("activate", second)
        third = prepare(self.settings, "a", self.candidate)
        write(self.candidate, {"kind": "rtsp", "url": "rtsp://127.0.0.1/changed"})
        with self.assertRaises(ValueError):
            self.apply("activate", third)
        fourth = prepare(self.settings, "a", self.candidate)
        bind(self.settings, "b", self.candidate, False)
        with self.assertRaises(ValueError):
            self.apply("activate", fourth)
        self.assertFalse(self.target.exists())

    def test_stale_commands_and_source_scope(self) -> None:
        """签码后另一操作员更新绑定，迟到命令、旧接入码与错机位均不可覆盖新来源。"""
        before = self.revision()
        code = prepare(self.settings, "a", self.candidate)
        other = write(self.home / "other.json", {"kind": "rtsp", "url": "rtsp://127.0.0.1/other"})
        bind(self.settings, "a", other, False)
        with self.assertRaises(ValueError):
            operate(self.home, "a", "camera-a", "remove", before)
        with self.assertRaises(ValueError):
            self.apply("activate", code)
        with self.assertRaises(PermissionError):
            operate(self.home, "a", "camera-b", "remove", self.revision())
        with self.assertRaises(ValueError):
            self.apply("invalid")
        self.assertEqual(read_private(self.target), read_private(other))

    async def test_supervision(self) -> None:
        """分析开关不重连。显式重连换代，停用取消采集，启用保留分析偏好。"""
        service = Service(self.settings, self.home / "unused")
        self.apply("activate", prepare(self.settings, "a", self.candidate))
        # sync 只分派任务。首次让出事件循环前先发出撤销，确保测试不会启动任何外部程序。
        await service.sync()
        first = service.tasks["a"]
        revision = self.revision()
        self.apply("pause")
        self.assertFalse(read_state(self.home, "a").analysis)
        self.assertNotEqual(self.revision(), revision)
        await service.sync()
        self.assertIs(service.tasks["a"], first)
        self.apply("reconnect")
        restart = read_state(self.home, "a").restart
        self.assertTrue(restart)
        await service.sync()
        await asyncio.gather(first, return_exceptions=True)
        self.assertTrue(first.cancelled())
        await service.sync()
        second = service.tasks["a"]
        self.apply("disable")
        await service.sync()
        await asyncio.gather(second, return_exceptions=True)
        await service.sync()
        self.assertTrue(second.cancelled())
        self.assertNotIn("a", service.tasks)
        self.assertEqual(service.channels["a"].status()["state"], "disabled")
        self.assertTrue(self.target.exists())
        for action in ("analyze", "pause", "reconnect"):
            with self.assertRaises(ValueError):
                self.apply(action)
        self.apply("enable")
        state = read_state(self.home, "a")
        self.assertTrue(state.enabled)
        self.assertFalse(state.analysis)
        self.assertNotEqual(state.restart, restart)
        self.apply("analyze")
        self.assertTrue(read_state(self.home, "a").analysis)
        self.assertEqual(read_state(self.home, "a").restart, state.restart)

    def test_unreadable_policy(self) -> None:
        """损坏或权限过宽时停止采集与分析，状态接口不透传私有字段。"""
        bind(self.settings, "a", self.candidate, False)
        path = write(self.home / "a.operation.json", {"enabled": "yes"})
        self.assertFalse(read_state(self.home, "a").enabled)
        write(path, {"enabled": True, "analyze": True, "restart": ""}).chmod(0o644)
        row = public_state(self.home, "a", {"state": "online", "source": "sensitive", "last_seen_ms": 123})
        self.assertEqual(row["device"], {"state": "disabled", "analysis": False, "lastSeen": 123,
                                         "revision": self.revision()})


@unittest.skipUnless(find_spec("trackers"), "监控桥需要独立的客流运行时")
class OperationAccessTest(_Fixture):
    """模拟 Web 管理员签发、撤销与替换配对，使用真实 SQLite 和网关工作线程。"""

    def setUp(self) -> None:
        """读取临时长期机位计划，监控桥只批准第一路。"""
        from monitor.access import Access
        from monitor.bridge import Bridge

        super().setUp()
        self.plan = write(self.home / "traffic.json", {
            "shop": "sample", "gateway": "local", "mode": "continuous", "start": int(time.time()) - 1,
            "channels": [dict(row, size=[640, 480], authorized=True, revision=1) for row in self.channels],
        })
        self.bridge = Bridge(self.plan, self.home, self.home / "traffic.sqlite", ["a"])
        self.origin = "https://monitor.example"
        self.socket = self.home / "monitor.sock"
        self.access = Access(self.bridge, self.socket, self.home, self.origin)
        self.addCleanup(self.access.close)
        self.proof = sha256(b"synthetic").hexdigest()
        database = self.home / "monitor.sqlite"
        self.writer = self.enterContext(closing(sqlite3.connect(database)))
        database.chmod(0o600)
        self.writer.execute("CREATE TABLE grants(token TEXT UNIQUE, shop TEXT, origin TEXT, binding TEXT, expires INTEGER)")

    def pair(self, **options: object) -> None:
        """模拟旧版仅含 manage 的配对，并允许显式增加设备操作权限。"""
        scope: dict[str, object] = {
            "shop": "store", "edgeShop": "sample", "gateway": "local", "socket": str(self.socket),
            "channels": ["a", "b"], "install": False, "manage": True,
        }
        scope.update(options)
        with self.writer:
            self.writer.execute("INSERT OR REPLACE INTO grants VALUES(?,?,?,?,?)",
                                (self.proof, "store", self.origin, json.dumps(scope), int(time.time() * 1000) + 60000))

    async def request(self, action: str, **options: object) -> dict[str, object]:
        """通过网关真实命令边界核验授权与双重版本，响应不得携带任何配对秘密。"""
        data: dict[str, object] = {
            "op": "device", "proof": self.proof, "store": "store", "channel": "a", "action": action,
            "shop": "sample", "gateway": "local", "version": self.bridge.plan.channels["a"].version,
            "revision": self.revision(),
        }
        data.update(options)
        _, reply = await self.access.dispatch(json.dumps(data).encode())
        if reply is None:
            self.fail("设备命令被转为普通预览请求")
        return reply.meta

    async def test_account_commands(self) -> None:
        """纯分析权限可暂停分析，不能操作其他设备能力或越权移除。"""
        from tests.test_traffic_access import account_scope

        account_scope(self.writer, self.proof, self.origin, str(self.socket), int(time.time()),
                      actions=("analyze", "pause"))
        bind(self.settings, "a", self.candidate, False)
        denied = {"ok": False, "reason": "denied"}
        for action in ("disable", "enable", "remove", "reconnect", "activate"):
            self.assertEqual(await self.request(action), denied)
        self.assertEqual(await self.request("pause", channel="b"), denied)
        self.assertEqual(await self.request("pause"), {"ok": True})
        with self.writer:
            self.writer.execute("DELETE FROM account_sessions")
        self.assertEqual(await self.request("analyze"), denied)
        self.assertTrue(self.target.exists())

    async def test_explicit_operations_only(self) -> None:
        """旧版标签管理、未授权通道、安装任务不能激活来源，独立操作授权可激活，撤权后立即拒绝。"""
        code = prepare(self.settings, "a", self.candidate)
        denied = {"ok": False, "reason": "denied"}
        for grant in ({}, {"operate": True, "manage": False}, {"operate": True, "install": True},
                      {"operate": True, "channels": ["b"]}, {"operate": "true"}):
            self.pair(**grant)
            self.assertEqual(await self.request("activate", code=code), denied)
            self.assertFalse(self.target.exists())
        self.pair(operate=True)
        self.assertEqual(await self.request("activate", code=code), {"ok": True})
        self.assertTrue(self.target.exists())
        with self.writer:
            self.writer.execute("DELETE FROM grants")
        self.assertEqual(await self.request("remove"), denied)
        self.assertTrue(self.target.exists())

    async def test_control_revision_and_scope(self) -> None:
        """门店、网关和获准机位必须匹配。旧操作版本与旧标定版本都不能移除新来源。"""
        bind(self.settings, "a", self.candidate, False)
        self.pair(operate=True)
        for fields in ({"channel": "b"}, {"store": "other"}, {"shop": "other"}, {"gateway": "other"},
                       {"proof": "0" * 64}, {"unexpected": "yes"}):
            self.assertEqual(await self.request("remove", **fields), {"ok": False, "reason": "denied"})
        old = self.revision()
        self.assertEqual(await self.request("pause"), {"ok": True})
        for version in ({"revision": old}, {"version": "0" * 64}):
            self.assertEqual(await self.request("remove", **version), {"ok": False, "reason": "changed"})
        self.assertEqual(await self.request("remove"), {"ok": True})
        self.assertFalse(self.target.exists())

    async def test_changed_plan(self) -> None:
        """计划文件被替换后，即使配对仍在也不得执行设备操作。"""
        self.pair(operate=True)
        bind(self.settings, "a", self.candidate, False)
        self.plan.unlink()
        self.assertEqual(await self.request("remove"), {"ok": False, "reason": "denied"})
        self.assertTrue(self.target.exists())

    async def test_scheduled_plan(self) -> None:
        """有限期验收计划不开放运维写入，即使换用新配对也不能解除保护。"""
        from monitor.access import Access
        from monitor.bridge import Bridge

        data = read_private(self.plan)
        write(self.plan, dict(data, mode="scheduled", end=int(time.time()) + 3600))
        self.bridge = Bridge(self.plan, self.home, self.home / "traffic.sqlite", ["a"])
        self.access = Access(self.bridge, self.socket, self.home, self.origin)
        self.addCleanup(self.access.close)
        self.pair(operate=True)
        bind(self.settings, "a", self.candidate, False)
        self.assertEqual(await self.request("remove"), {"ok": False, "reason": "denied"})
        self.assertTrue(self.target.exists())

    async def test_device_named_channel(self) -> None:
        """预览请求仅凭通道名等于 device 不应进入设备操作分支。"""
        line = json.dumps({"op": "frame", "channel": "device"}).encode()
        self.assertEqual(await self.access.dispatch(line), (line, None))
