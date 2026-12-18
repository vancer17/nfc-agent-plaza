"""门店米家换址的并发、冲突、撤销、回退与脱敏测试。所有设备、清单和网络证据均为合成数据。"""

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from time import monotonic_ns
from unittest.mock import patch

from camera_edge.config import (
    bind,
    binding,
    commit_address,
    inspect_bindings,
    load_settings,
    read_private,
    revoke,
)
from camera_edge.inventory import InventoryError
from camera_edge.network import PathCheck
from camera_edge.recovery import InventoryPool, Recovery, diagnose
from camera_edge.service import Service

_MAC = "02:00:00:00:10:01"
_OLD = "192.168.27.13"
_NEW = "192.168.27.14"


def _source(ip: str, did: int = 11) -> dict[str, object]:
    """合成一个已确认的绑定，保留镜头及画质参数以验证换址不能修改它们。"""
    return {"kind": "xiaomi", "owner_confirmed": True, "token": "V1:no-real-token",
            "url": f"xiaomi://12:cn@{ip}?did={did}&model=test.camera.cam&channel=2&audio=0&subtype=sd"}


def _devices(ip: str = _NEW, mac: str = _MAC) -> dict[str, object]:
    """清单只有主设备标识；即使原昵称已失效也应正确匹配。"""
    return {"sources": [{"name": "任意新昵称", "url": f"xiaomi://12:cn@{ip}?did=11&model=test.camera.cam",
                         "info": f"ip: {ip}, mac: {mac}"}]}


def _save(file: Path, data: dict[str, object]) -> Path:
    """只在本次临时目录生成私有配置。"""
    file.write_text(json.dumps(data))
    file.chmod(0o600)
    return file


class RecoveryTests(unittest.IsolatedAsyncioTestCase):
    """在真实临时绑定上执行监督器的两阶段核验，阻断所有实际设备和云端访问。"""

    def setUp(self) -> None:
        """模拟同店两路，实际绑定第一路，使用合成厂商清单与内核查询边界。"""
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.config = self.home / "edge.json"
        self.candidate = _save(self.home / "test.json", _source(_OLD))
        self.rule = {"mac": _MAC, "firewall": "cs2"}
        self.setup_channels(self.rule)
        self.file = binding(self.settings, "a")
        bind(self.settings, "a", self.candidate, False)
        self.binary = self.home / "unused"
        self.access = inspect_bindings(self.settings)
        self.pool = InventoryPool(self.binary)
        self.flow = Recovery(self.pool, self.settings, "a", self.access)
        self.cloud = self.enterContext(patch("camera_edge.recovery.fetch_inventory", return_value=_devices()))
        self.route = self.enterContext(patch("camera_edge.recovery.inspect_path",
                                             return_value=PathCheck("ready", "match", "match")))

    def setup_channels(self, rule: object) -> None:
        """配置两条通道，仅第一条启用自动换址。"""
        _save(self.config, {"channels": [{"id": "a", "source_id": "first", "recovery": rule},
                                         {"id": "b", "source_id": "other"}]})
        self.settings = load_settings(self.home)

    def test_policy(self) -> None:
        """拒绝缺字段、无效网卡、错误策略与非米家来源。"""
        for rule in (None, True, {}, {"mac": _MAC}, dict(self.rule, mac="00:00:00:00:00:00"),
                     dict(self.rule, firewall=False), dict(self.rule, other=True)):
            with self.assertRaises(ValueError):
                self.setup_channels(rule)
        self.setup_channels(self.rule)
        rtsp = _save(self.candidate, {"kind": "rtsp", "url": "rtsp://127.0.0.1/test"})
        with self.assertRaises(ValueError):
            bind(self.settings, "a", rtsp, True)
        self.assertEqual(read_private(self.file), _source(_OLD))

    async def test_manual_diagnosis(self) -> None:
        """只读检查明确报告规则差异，普通输出与日志不含设备标识和凭据。"""
        self.route.return_value = PathCheck("firewall_mismatch", "match", "mismatch",
                                            {"applied": {"device_ip": _OLD}})
        report = await diagnose(self.settings, self.binary, "a", False)
        self.assertEqual(report["code"], "firewall_mismatch")
        self.assertFalse(report["ok"])
        for value in (_NEW, _OLD, _MAC, "V1:", "xiaomi://", "did=", "任意新昵称"):
            self.assertNotIn(value, json.dumps(report, ensure_ascii=False))
        private = await diagnose(self.settings, self.binary, "a", True)
        self.assertEqual((private["candidate_ip"], private["bound_ip"]), (_NEW, _OLD))
        self.assertNotIn("V1:", json.dumps(private))
        self.assertEqual(inspect_bindings(self.settings), self.access)

    async def test_existing_config_is_manual_only(self) -> None:
        """旧配置不自动查询，显式诊断可比较地址和邻居，不启用规则、写回或实际取流。"""
        _save(self.config, {"channels": [{"id": "a", "source_id": "first"}]})
        config = load_settings(self.home)
        with patch("camera_edge.session.child") as worker:
            with self.assertRaisesRegex(InventoryError, "recovery_disabled"):
                await Recovery(self.pool, config, "a", self.access).prepare()
            self.cloud.assert_not_called()
            self.route.return_value = PathCheck("ready", "match")
            result = await diagnose(config, self.binary, "a", False)
            self.route.assert_called_once_with(_NEW, _MAC, require_firewall=False)
            self.assertFalse(result["automatic"])
            self.assertTrue(result["changed"])
            self.assertNotIn(_NEW, json.dumps(result))
            self.assertEqual(read_private(self.file), _source(_OLD))
            worker.assert_not_called()

    async def test_separate_stores(self) -> None:
        """两店的私网地址相同，互相独立的边缘配置、清单缓存和授权版本不能串用。"""
        with tempfile.TemporaryDirectory() as other:
            home = Path(other)
            _save(home / "edge.json", {"channels": [{"id": "a", "source_id": "first", "recovery": self.rule}]})
            config = load_settings(home)
            bind(config, "a", _save(self.candidate, _source(_NEW, 22)), False)
            before = inspect_bindings(config)
            await self.flow.prepare()
            await self.flow.confirm(monotonic_ns())
            self.assertEqual(inspect_bindings(config), before)
            self.assertNotEqual(self.access["a"].data, before["a"].data)
            self.assertEqual(read_private(self.file), _source(_NEW))

    async def test_shared_inventory(self) -> None:
        """同一轮多路清单请求合并，授权变更后不得沿用旧清单。"""
        original = _source(_OLD)
        values = await asyncio.gather(self.pool.load(original), self.pool.load(_source(_NEW, 22)))
        self.assertIs(values[0], values[1])
        self.assertEqual(self.cloud.call_count, 1)
        await self.pool.load(dict(original, token="V1:replacement"))
        self.assertEqual(self.cloud.call_count, 2)
        self.assertNotIn(_NEW, repr(values))

    async def test_revoke_before_query(self) -> None:
        """查询名额用尽时撤销授权，队列释放后不得用已失效的授权再查询或拉流。"""
        service = Service(self.settings, self.binary)
        slots = asyncio.Semaphore(0)
        with patch.object(service.inventory, "_slots", slots), patch("camera_edge.session.child") as worker:
            await service.sync()
            await asyncio.sleep(0)
            self.assertEqual(service.channels["a"].state, "checking_address")
            revoke(self.settings, "a")
            await service.sync()
            await asyncio.gather(service.retiring["a"], return_exceptions=True)
            slots.release()
            await service.sync()
            await asyncio.sleep(0.02)
            self.assertEqual(service.channels["a"].state, "unbound")
            self.cloud.assert_not_called()
            worker.assert_not_called()

    async def test_retirement_during_commit(self) -> None:
        """收回 B 路任务期间 A 路提交新址，监督器必须使用回收完成后的最新授权版本。"""
        self.settings.channels["a"] = self.settings.channels.pop("a")
        service = Service(self.settings, self.binary)
        service.access = self.access
        service.retiring["b"] = asyncio.create_task(asyncio.sleep(0))
        await service.retiring["b"]
        service.tasks["a"] = task = asyncio.create_task(asyncio.sleep(20))

        async def retire(task: asyncio.Task[None], *, return_exceptions: bool) -> None:
            """模拟异步回收窗口，无论当前 Python 是否会对已完成任务让出执行权。"""
            self.assertTrue(return_exceptions)
            await task
            self.access["a"] = commit_address(self.settings, "a", self.access["a"], _source(_NEW))

        try:
            with patch("camera_edge.service.asyncio.gather", retire):
                await service.sync()
            self.assertEqual(read_private(self.file), _source(_NEW))
            self.assertIs(service.tasks.get("a"), task)
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    async def test_unrelated_invalid_binding(self) -> None:
        """其他通道文件损坏或已取消所有者确认时，本路仍可独立核验、提交和恢复。"""
        other = _save(binding(self.settings, "b"), _source(_NEW, 22))
        other.write_text("{")
        self.assertEqual(inspect_bindings(self.settings)["b"].state, "invalid")
        self.assertEqual(await self.flow.prepare(), _source(_NEW))
        _save(other, dict(_source(_NEW, 22), owner_confirmed=False))
        self.assertEqual(inspect_bindings(self.settings)["b"].state, "auth_required")
        await self.flow.confirm(monotonic_ns())
        self.assertEqual(read_private(self.file), _source(_NEW))

    async def test_failure_cooldown(self) -> None:
        """失败也需限频，过期后新查询可以恢复，不能在不可用期间尝试旧地址。"""
        self.cloud.side_effect = [InventoryError("inventory_unavailable"), _devices()]
        with patch("camera_edge.recovery.INVENTORY_TTL", 0.05):
            for _ in range(2):
                with self.assertRaisesRegex(InventoryError, "inventory_unavailable"):
                    await self.flow.prepare()
            self.route.assert_not_called()
            self.assertEqual(self.cloud.call_count, 1)
            await asyncio.sleep(0.1)
            self.assertEqual(await self.flow.prepare(), _source(_NEW))
            self.assertEqual(self.cloud.call_count, 2)

    async def test_healthy_observation(self) -> None:
        """健康期间发现新地址只记为候选，不替换绑定或切换媒体会话。"""
        with patch("camera_edge.recovery.RECHECK_SECONDS", 0.01):
            task = asyncio.create_task(self.flow.monitor())
            try:
                async with asyncio.timeout(2):
                    while not self.flow.latest.changed:
                        await asyncio.sleep(0.01)
                self.assertFalse(self.flow.pending)
                self.assertEqual(self.flow.migrations, 0)
                self.assertEqual(inspect_bindings(self.settings), self.access)
                self.assertEqual(read_private(self.file), _source(_OLD))
            finally:
                task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    async def test_auth_latch(self) -> None:
        """明确拒绝只查询一次，未触发任何取流，直到管理员更新原授权。"""
        self.cloud.side_effect = InventoryError("auth_required")
        service = Service(self.settings, self.binary)
        with patch("camera_edge.session.child") as worker:
            await service.sync()
            await asyncio.wait_for(service.tasks["a"], 2)
            await service.sync()
            self.assertEqual(service.channels["a"].state, "auth_required")
            self.assertEqual(self.cloud.call_count, 1)
            self.route.assert_not_called()
            worker.assert_not_called()

    async def test_conflicting_bindings(self) -> None:
        """另一台已登记相机占用新地址时，即使清单只含一台也不得交接。"""
        bind(self.settings, "b", _save(self.candidate, _source(_NEW, 22)), False)
        with self.assertRaisesRegex(InventoryError, "address_conflict"):
            await self.flow.prepare()
        self.route.assert_not_called()
        self.assertEqual(read_private(self.file), _source(_OLD))

    async def test_wrong_mac(self) -> None:
        """DID 相同但与管理员登记 MAC 冲突时不得继续使用候选。"""
        self.cloud.return_value = _devices(mac="02:00:00:00:10:02")
        with self.assertRaisesRegex(InventoryError, "identity_conflict"):
            await self.flow.prepare()
        self.route.assert_not_called()

    async def test_missing_evidence(self) -> None:
        """不要求专用防火墙时，变更后的地址也必须有同链路邻居证据。"""
        self.setup_channels(dict(self.rule, firewall="none"))
        self.flow = Recovery(self.pool, self.settings, "a", self.access)
        self.route.return_value = PathCheck("ready", "unknown")
        with self.assertRaisesRegex(InventoryError, "neighbor_unconfirmed"):
            await self.flow.prepare()
        self.assertFalse(self.flow.pending)
        self.route.return_value = PathCheck("ready", "match")
        await self.flow.prepare()
        self.route.return_value = PathCheck("neighbor_conflict", "conflict")
        with self.assertRaisesRegex(InventoryError, "neighbor_conflict"):
            await self.flow.confirm(monotonic_ns())
        self.assertEqual(read_private(self.file), _source(_OLD))

    async def test_stale_and_changed_rules(self) -> None:
        """首帧过龄或握手期间规则改变，旧配置仍可用，审计分别累计。"""
        for code in ("stale_candidate", "firewall_stale"):
            self.route.return_value = PathCheck("ready", "match", "match")
            await self.flow.prepare()
            if code == "firewall_stale":
                self.route.return_value = PathCheck(code, "match", "stale")
            with self.assertRaisesRegex(InventoryError, code):
                await self.flow.confirm(monotonic_ns() - 2_000_000_000)
            self.flow.reject(code)
            self.assertEqual(read_private(self.file), _source(_OLD))
        self.assertEqual(self.flow.rollbacks, 2)
        self.assertFalse(self.flow.pending)

    async def test_revoke_and_rebind_during_warmup(self) -> None:
        """撤销未完成的取流、同设备更新授权时，过期任务均不能覆盖新决定。"""
        await self.flow.prepare()
        revoke(self.settings, "a")
        with self.assertRaisesRegex(InventoryError, "commit_failed"):
            await self.flow.confirm(monotonic_ns())
        self.assertFalse(self.file.exists())
        manual = dict(_source(_OLD), token="V1:new")
        bind(self.settings, "a", _save(self.candidate, manual), False)
        with self.assertRaisesRegex(InventoryError, "commit_failed"):
            await self.flow.confirm(monotonic_ns())
        self.assertEqual(read_private(self.file), manual)

    def test_only_host_can_change(self) -> None:
        """即使候选对象被改写，提交入口也拒绝变更账号、镜头、令牌和画质。"""
        good = _source(_NEW)
        original = self.access["a"]
        url = str(good["url"])
        for data in (dict(good, token="V1:new"), dict(good, url=url.replace("12:cn", "28:cn")),
                     dict(good, url=url.replace("sd", "hd")), dict(good, url=url.replace("=2&", "=0&"))):
            with self.assertRaises(ValueError):
                commit_address(self.settings, "a", original, data)
        self.assertEqual(self.access, inspect_bindings(self.settings))

    async def test_unchanged_after_commit(self) -> None:
        """原子提交和监督器版本同步，再次连接同地址不写文件也不会重复计迁移。"""
        self.assertEqual(await self.flow.prepare(), _source(_NEW))
        self.assertEqual(read_private(self.file), _source(_OLD))
        await self.flow.confirm(monotonic_ns())
        updated = inspect_bindings(self.settings)
        self.assertEqual(updated, self.access)
        self.assertEqual(read_private(self.file), _source(_NEW))
        await self.flow.prepare()
        await self.flow.confirm(monotonic_ns())
        self.assertEqual(inspect_bindings(self.settings), updated)
        self.assertEqual(self.flow.migrations, 1)
        self.assertIsNotNone(self.flow.verified_utc)
        self.assertNotIn(_NEW, json.dumps(self.flow.status()))
