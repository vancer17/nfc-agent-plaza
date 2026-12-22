"""长期模式回归。使用临时私有计划、匿名合成帧和受控时钟，不访问摄像头或线上数据库。"""

import asyncio
import time
import unittest
from dataclasses import replace
from fractions import Fraction
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("长期模式使用独立客流 CPU 运行时")

from camera_edge import bind_local as _bind
from camera_edge.config import _publish
from monitor.__main__ import serve as monitor_serve
from monitor.bridge import Bridge
from traffic.config import load_plan, parse_plan
from traffic.engine import Engine
from traffic.frames import Sample
from traffic.guard import PlanGuard
from traffic.live import LiveHeat
from traffic.service import _Slot, _sync_analysis
from traffic.store import Store
from traffic.types import HeatDelta

_MIDNIGHT = 1_800_028_800  # 上海零点，同时是五分钟桶边界。
_DAY = 86400  # 计划统一按 UTC 整秒结算。


def _doc(start: int) -> dict[str, object]:
    """两台预登记的合成机位，各自独立启用实时热度。"""
    return {"shop": "sample", "gateway": "local", "mode": "continuous", "start": start,
            "channels": [{"id": key, "authorized": True, "source_id": "cam-" + key, "size": [1280, 720],
                          "revision": 1, "heatmap": True} for key in "ab"]}


class ContinuousTest(unittest.TestCase):
    """严格区分授权撤销、长期运行、停机缺测和机位暂停。"""

    def setUp(self) -> None:
        """各例独立使用同账号私有目录。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.db = self.root / "test.sqlite"
        self.config = self.root / "traffic.json"
        self.doc = _doc(int(time.time()) - 90 * _DAY)
        _publish(self.config, self.doc, False)
        self.plan = load_plan(self.config)

    def test_mode_is_explicit(self) -> None:
        """缺字段、混合两种模式或把普通限时计划延长到三十一天以上均失败。"""
        self.assertEqual(self.plan.mode, "continuous")
        self.assertIsNone(self.plan.end)
        self.assertFalse(self.plan.active(self.plan.start - 1))
        self.assertTrue(self.plan.active(self.plan.start + 365 * _DAY))
        self.assertFalse(self.plan.active(float("inf")))
        self.assertIsNone(self.plan.retention_days)
        self.assertEqual(parse_plan(dict(self.doc, retention_days=30)).retention_days, 30)
        with self.assertRaises(ValueError):
            self.plan.scheduled_end()
        legacy = _doc(1)
        del legacy["mode"]
        for bad in (legacy, dict(legacy, mode="scheduled"), dict(legacy, mode="other", end=2),
                    dict(legacy, end=31 * _DAY + 2), dict(legacy, retention_days=7, end=5),
                    dict(self.doc, end=None), dict(self.doc, end=1), dict(self.doc, retention_days=True)):
            with self.assertRaises(ValueError):
                parse_plan(bad)
        scheduled = parse_plan(dict(legacy, end=31 * _DAY + 1))
        self.assertEqual(scheduled.mode, "scheduled")
        self.assertFalse(scheduled.active(scheduled.scheduled_end()))

    def test_midnight_and_downtime(self) -> None:
        """初次启动无虚构旧记录。跨日不截断，重启按游标补停机缺口且不恢复上一代热度。"""
        plan = parse_plan(_doc(_MIDNIGHT - 90 * _DAY))
        start = _MIDNIGHT - 1
        with Store(self.db, plan.shop, plan.gateway) as store:
            engine = Engine(plan, store, live=LiveHeat(plan, start))
            for i in range(10):
                engine.push(Sample("a", "first", i + 1, Fraction(i, 5), start + i / 5, boxes=()))
            engine.finish(start + 2)
            rows = [r for r in store.rows(plan.start, start + 2) if r["channel"] == "a"]
            self.assertEqual([r["planned_seconds"] for r in rows], [1, 1])
            self.assertEqual(store.resume("a"), (start + 1, "first.10"))
        with Store(self.db, plan.shop, plan.gateway) as store:
            live = LiveHeat(plan, _MIDNIGHT + 601)
            engine = Engine(plan, store, live=live)
            engine.push(Sample("a", "first", 10, Fraction(9, 5), start + 1.8, boxes=()))
            engine.push(Sample("a", "next", 1, Fraction(0), _MIDNIGHT + 601, boxes=()))
            engine.finish(_MIDNIGHT + 602)
            self.assertEqual(store.resume("a"), (_MIDNIGHT + 601, "next.1"))
            rows = [r for r in store.rows(plan.start, _MIDNIGHT + 602) if r["channel"] == "a"]
            self.assertEqual([r["planned_seconds"] for r in rows], [1, 300, 300, 2])
            self.assertEqual((rows[2]["status"], rows[2]["average"]), ("missing", None))
            self.assertEqual(live.read("a", "first", "dwell", "5m", _MIDNIGHT + 602)["status"], "missing")

    def test_pause_one_channel(self) -> None:
        """暂存帧和热度在暂停时清空，其他机位不重启，恢复后旧观测不能写回。"""
        start = int(time.time()) // 5 * 5 - 60
        live = LiveHeat(self.plan, start)
        store = self.enterContext(Store(self.db, self.plan.shop, self.plan.gateway))
        engine = Engine(self.plan, store, live=live)
        a, b = [_Slot(c, "") for c in self.plan.channels.values()]
        a.pending = Sample("a", "epoch", 1, Fraction(0), start + 59, boxes=())
        for c in self.plan.channels.values():
            for second in range(start, start + 60):
                live.commit(c, "epoch", second, 1., HeatDelta({10: 1.}))
        path = self.root / "a.operation.json"
        _publish(path, {"enabled": True, "analyze": False, "restart": ""}, False)
        _sync_analysis(self.root, [a, b], engine, live, start + 60)
        self.assertEqual(a.take(), (None, 0, None))
        self.assertFalse(a.enabled)
        self.assertTrue(b.enabled)
        with self.assertRaises(BlockingIOError):
            live.read("a", "epoch", "dwell", "5m", start + 60)
        self.assertEqual(live.read("b", "epoch", "dwell", "5m", start + 60)["status"], "ok")
        _publish(path, {"enabled": True, "analyze": True, "restart": ""}, True)
        _sync_analysis(self.root, [a, b], engine, live, start + 65)
        self.assertTrue(a.enabled)
        live.commit(a.channel, "epoch", start + 61, 1., HeatDelta({10: 1.}))
        self.assertEqual(live.read("a", "epoch", "dwell", "5m", start + 65)["status"], "missing")
        progress = store.resume("a")
        assert progress is not None
        self.assertEqual(progress[0], start + 64)
        self.assertEqual(b.generation, 0)

    def test_fast_pause_and_resume(self) -> None:
        """策略复核前暂停后立即恢复，旧热度立即不可读，复核后不沿用原跟踪状态。"""
        start = int(time.time()) // 5 * 5 - 60
        live = LiveHeat(self.plan, start, home=self.root)
        store = self.enterContext(Store(self.db, self.plan.shop, self.plan.gateway))
        engine = Engine(self.plan, store, live=live)
        slot = _Slot(self.plan.channels["a"], "")
        _sync_analysis(self.root, [slot], engine, live, start)
        for second in range(start, start + 60):
            live.commit(slot.channel, "epoch", second, 1., HeatDelta({10: 1.}))
        for key in ("a", "b"):
            for seq in (1, 2):
                engine.push(Sample(key, "epoch", seq, Fraction(seq - 1, 5),
                                   start + 59.4 + seq / 5, boxes=((200., 50., 280., 250., .9),)))
        previous_generation = engine.streams["a"].generation
        unaffected = engine.streams["b"].tracker
        self.assertIsNotNone(engine.streams["a"].tracker)
        self.assertEqual(live.read("a", "epoch", "dwell", "5m", start + 60)["status"], "ok")
        for enabled in (False, True):
            _publish(self.root / "a.operation.json", {"enabled": True, "analyze": enabled, "restart": ""}, True)
        with self.assertRaises(BlockingIOError):
            live.read("a", "epoch", "dwell", "5m", start + 60)
        _sync_analysis(self.root, [slot], engine, live, start + 60)
        self.assertTrue(slot.enabled)
        self.assertEqual(slot.generation, 1)
        self.assertIsNone(engine.streams["a"].tracker)
        self.assertIs(engine.streams["b"].tracker, unaffected)
        self.assertEqual(engine.streams["a"].meter.quality["reset"], 1)
        self.assertEqual(live.read("a", "epoch", "dwell", "5m", start + 60)["status"], "missing")
        engine.push(Sample("a", "epoch", 3, Fraction(2, 5), start + 60.2,
                           boxes=((200., 50., 280., 250., .9),)))
        self.assertGreater(engine.streams["a"].generation, previous_generation)
        self.assertEqual(engine.streams["a"].meter.observations[-1][1], [])

    def test_maintenance_during_active_or_recovery(self) -> None:
        """运行中或校时期间新增维护记录都永久中断旧授权，移除记录也不重新启动。"""
        running = PlanGuard(self.config, self.root, self.plan)
        waiting = PlanGuard(self.config, self.root, self.plan)
        waiting.anchor -= 5
        self.assertFalse(waiting.active())
        self.assertTrue(waiting.recovering())
        marker = self.root / ".maintenance.sample.local.json"
        _publish(marker, {"a": {"revision": 1, "fingerprint": None}}, False)
        self.assertFalse(running.active())
        self.assertFalse(waiting.recovering())
        marker.unlink()
        self.assertFalse(running.active())
        self.assertFalse(waiting.resume())

    def test_latest_only(self) -> None:
        """推理较慢时每路只通知一次，积压只保留最新样本，覆盖数单独计入。

        :returns: 无。
        """
        slot = _Slot(self.plan.channels["a"], "")
        for seq in range(1, 51):
            sample = Sample("a", "epoch", seq, Fraction(seq, 5), self.plan.start + seq / 5, boxes=())
            self.assertEqual(slot.offer(slot.generation, sample), seq == 1)
        item, skipped, failure = slot.take()
        self.assertEqual((item, skipped, failure), (sample, 49, None))
        self.assertTrue(slot.offer(slot.generation, "unavailable"))
        self.assertEqual(slot.take(), (None, 0, "unavailable"))

    def test_inflight_pause(self) -> None:
        """即使同一次推理内快速暂停再恢复，旧代次迟到的帧或错误也不进入待处理队列。"""
        slot = _Slot(self.plan.channels["a"], "")
        generation = slot.generation
        slot.set_analysis(False, time.time())
        slot.set_analysis(True, time.time())
        self.assertFalse(slot.offer(generation, "unavailable"))
        self.assertEqual(slot.take(), (None, 0, None))

    def test_pending_order_and_connection_boundary(self) -> None:
        """同代后续帧等待在途帧。退序、错路不能顶掉有效样本，断流立即撤销在途资格。"""
        slot = _Slot(self.plan.channels["a"], "epoch.1")
        first = Sample("a", "epoch", 2, Fraction(1, 5), self.plan.start + .2, native=True)
        self.assertTrue(slot.offer(0, first))
        self.assertEqual(slot.take(), (first, 0, None))
        later = replace(first, seq=4, pts=Fraction(3, 5), utc=self.plan.start + .6)
        self.assertTrue(slot.offer(0, later))
        for bad in (first, later, replace(later, channel="b", seq=5, utc=later.utc + .2)):
            self.assertFalse(slot.offer(0, bad))
        self.assertTrue(slot.current(0, first.epoch))
        self.assertEqual(slot.take(), (later, 0, None))
        self.assertTrue(slot.offer(0, "unavailable"))
        self.assertFalse(slot.current(0, later.epoch))
        recovered = replace(first, seq=1, epoch="next", utc=self.plan.start + 1)
        self.assertFalse(slot.offer(0, recovered))
        self.assertEqual(slot.take(), (recovered, 0, "unavailable"))
        self.assertFalse(slot.current(0, later.epoch))
        self.assertTrue(slot.current(0, recovered.epoch))

    def test_pending_uses_source_sequence_instead_of_delivery_utc(self) -> None:
        """同源较新序号可覆盖待处理帧，即使其交付 UTC 早于先前值。"""
        slot = _Slot(self.plan.channels["a"], "epoch.1")
        first = Sample("a", "epoch", 2, Fraction(1, 5), self.plan.start + 1.2,
                       delivery_mono_ns=1000)
        later = replace(first, seq=3, pts=Fraction(2, 5), utc=self.plan.start + .4, delivery_mono_ns=1100)
        self.assertTrue(slot.offer(0, first))
        self.assertFalse(slot.offer(0, later))
        self.assertFalse(slot.offer(0, first))
        self.assertEqual(slot.take(), (later, 1, None))
        slot.set_analysis(False, self.plan.start + 2)
        self.assertFalse(slot.offer(0, replace(later, seq=4, pts=Fraction(3, 5))))

    def test_old_epoch_delivery_does_not_replace_current_source(self) -> None:
        """取走新段的帧后仍保留交付游标，迟到旧代不能令正在推理的新段失效。"""
        slot = _Slot(self.plan.channels["a"], "")
        first = Sample("a", "old", 1, Fraction(0), self.plan.start + 1., delivery_mono_ns=1000)
        current = replace(first, epoch="new", utc=self.plan.start + .9, delivery_mono_ns=1100)
        self.assertTrue(slot.offer(0, first))
        self.assertFalse(slot.offer(0, current))
        self.assertEqual(slot.take(), (current, 1, None))
        self.assertFalse(slot.offer(0, replace(first, seq=20)))
        self.assertTrue(slot.current(0, "new"))
        self.assertEqual(slot.take(), (None, 0, None))

    def test_guard_never_revives_revoked_plan(self) -> None:
        """即使配置内容相同，恢复时也要拒绝已更换身份的文件。"""
        guard = PlanGuard(self.config, self.root, self.plan)
        guard.anchor -= 5
        self.assertFalse(guard.active())
        self.assertTrue(guard.recovering())
        self.assertFalse(guard.resume())
        _publish(self.config, self.doc, True)
        self.assertFalse(guard.recovering())
        self.assertFalse(guard.resume())
        self.assertFalse(guard.active())
        self.assertTrue(guard.revoked)

    def test_rollback_waits_for_previous_wall(self) -> None:
        """回拨后需同时满足稳定时长和旧授权使用时间上界，未追平时不能提前恢复。"""
        with patch("traffic.guard.time") as clock:
            wall = self.plan.start + 300
            clock.time.return_value = wall
            clock.clock_gettime.return_value = 100
            guard = PlanGuard(self.config, self.root, self.plan)
            clock.time.return_value = wall - 10
            self.assertFalse(guard.active())
            self.assertFalse(guard.resume())
            clock.time.return_value = wall - 5
            clock.clock_gettime.return_value = 105
            self.assertFalse(guard.resume())
            clock.time.return_value = wall
            clock.clock_gettime.return_value = 110
            self.assertTrue(guard.resume())
            self.assertTrue(guard.active())

    def test_bridge_recovers_only_continuous(self) -> None:
        """真实 Unix 监听端在时钟稳定后允许重建，明确限时和维护入口不会自动恢复。"""
        bridge = Bridge(self.config, self.root, self.db, ["a"])
        bridge.guard.anchor -= 2
        old = bridge.views["a"]
        with _bind(self.root / "test.sock", self.root.stat().st_uid) as listener:
            self.assertTrue(asyncio.run(monitor_serve(bridge, listener, self.root.stat().st_uid)))
        self.assertTrue(bridge.authorized())
        self.assertIsNot(bridge.views["a"], old)
        install = Bridge(self.config, self.root, self.db, ["a"], install=True)
        install.guard.anchor -= 2
        self.assertFalse(install.authorized())
        self.assertFalse(install.recovering())
        now = int(time.time())
        _publish(self.config, dict(self.doc, mode="scheduled", start=now - 1, end=now + 60), True)
        scheduled = Bridge(self.config, self.root, self.db, ["a"])
        scheduled.guard.anchor -= 2
        self.assertFalse(scheduled.authorized())
        self.assertFalse(scheduled.recovering())

    def test_retention_confirmed_only(self) -> None:
        """清理不删除待发修订、当前游标和未过期的桶。"""
        store = self.enterContext(Store(self.db, self.plan.shop, self.plan.gateway))
        for i in range(4):
            store.write("a", "v", i * 300, str(i), {"front": "view"})
        old = store.batch(4)
        store.acknowledge([old[0], old[2], old[3]])
        self.assertEqual(store.prune_confirmed(599), 1)
        self.assertEqual(store.prune_confirmed(900), 1)
        self.assertEqual(store.prune_confirmed(1200), 0)
        self.assertEqual(store.pending(), 1)
        self.assertEqual(store.resume("a"), (900, "3"))
        self.assertEqual([r["start"] for r in store.rows(0, 1200)], [300, 900])
