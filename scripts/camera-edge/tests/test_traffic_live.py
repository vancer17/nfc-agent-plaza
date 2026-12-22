"""P1 实时热度验收。使用合成轨迹、临时 SQLite 和同账号 Unix 套接字，不访问现场画面。"""

import sqlite3
import time
import unittest
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event

from traffic.aggregate import Meter
from traffic.config import Plan, parse_plan
from traffic.heat import read_heat
from traffic.live import LiveHeat, Metric, read_live_heat, serve_heat
from traffic.store import Store
from traffic.types import HeatDelta, Track

_START = 1_800_000_000  # 北京时间 16:00，五分钟和五秒的公共边界。


def _plan(start: int = _START, **extra: object) -> Plan:
    """配对两个有独立来源的机位和一个未启用热度的机位。"""
    return parse_plan({"shop": "trial", "gateway": "local", "start": start, "end": start + 2 * 86400,
                       "channels": [{"id": key, "source_id": "cam-" + key, "revision": 1, "authorized": True,
                                     "size": [1280, 720], "heatmap": key != "c",
                                     "position_regions": [[[0, 0], [1, 0], [1, 1], [0, 1]]],
                                     **extra} for key in "abc"]})


def _fill(live: LiveHeat, start: int, stop: int, epoch: str = "first", *, key: str = "a", value: int = 1) -> None:
    """填入可直接对账的连续整秒，每个有效秒带一份增量。"""
    delta = HeatDelta({1: float(value)}, {2: value})
    for second in range(start, stop):
        live.commit(live.plan.channels[key], epoch, second, 1., delta)


def _observe(meter: Meter, duration: int, epoch: str = "first") -> None:
    """固定 5 fps 往返两格，同时经过质量门槛、单镜规则与客流事务。"""
    start = meter.second
    for tick in range(duration * 5):
        at = start + tick / 5
        meter.advance(at, contiguous=True)
        meter.cursor = f"{epoch}.{tick + 1}"
        meter.quality["supplied_frames"] += 1
        x = 88 + 16 * (tick // 5 % 2)
        meter.observe(at, [Track(1, (x - 5., 60., x + 5., 104.), .95, position_valid=True)])
    meter.advance(start + duration, contiguous=True)


class LiveWindowTests(unittest.TestCase):
    """验证按完整五秒片滚动、跨日、断流、重启和代次的时间边界。"""

    def test_first_readable_observation_notifies_once_per_ring(self) -> None:
        """通知晚于完整片可读，先于展示样本门槛；换源或恢复新环均重新通知。"""
        plan = _plan()
        now, epoch = [_START + 5], ["first"]
        notices: list[tuple[str, str, int]] = []

        def observed(channel: str, version: str) -> None:
            """在通知内实际读取，证明写锁已释放且本次有效片已经可见。"""
            report = live.read(channel, epoch[0], "dwell", "5m", now[0])
            self.assertGreater(report["coverage"], 0)
            self.assertEqual(report["status"], "insufficient")
            notices.append((channel, version, report["start"]))

        live = LiveHeat(plan, _START, on_observed=observed)
        _fill(live, _START, _START + 4)
        self.assertFalse(notices)
        self.assertEqual(live.read("a", "first", "dwell", "5m", _START + 4)["coverage"], 0)
        _fill(live, _START + 4, _START + 10)
        self.assertEqual(notices, [("a", plan.channels["a"].version, _START)])
        epoch[0], now[0] = "next", _START + 15
        _fill(live, _START + 10, _START + 15, epoch[0])
        self.assertEqual(len(notices), 2)
        self.assertEqual(notices[-1][2], _START + 10)
        live.set_analysis("a", False, _START + 15, "paused")
        live.set_analysis("a", True, _START + 16, "resumed")
        now[0] = _START + 20
        _fill(live, _START + 16, _START + 20, epoch[0])
        self.assertEqual(len(notices), 3)
        self.assertEqual(notices[-1][2], _START + 16)

    def test_rolling_windows_and_partial_slice(self) -> None:
        """跨过环形缓冲一圈，校验左右边界和未完成片，独立机位不得混合。"""
        live = LiveHeat(_plan(), _START)
        end = _START + 3900
        _fill(live, _START, end - 3600, value=3)
        _fill(live, end - 3600, end - 900, value=2)
        _fill(live, end - 900, end - 300, value=4)
        _fill(live, end - 300, end + 4)
        _fill(live, end - 300, end, key="b", value=5)
        self.assertEqual(len(live._rings["a"].ring), 720)
        for period in ("15m", "1h", "today"):
            self.assertRaises(ValueError, live.read, "a", "first", "dwell", period, end + 4)
        for metric in ("dwell", "passages"):
            report = live.read("a", "first", metric, "5m", end + 4)
            self.assertEqual((report["start"], report["end"], report["coverage"]), (end - 300, end, 1.))
            self.assertEqual((sum(report["values"]), report["reference"]), (300, None))
        self.assertEqual(sum(live.read("b", "first", "dwell", "5m", end)["values"]), 1500)
        _fill(live, end + 4, end + 5, value=2)
        self.assertEqual(sum(live.read("a", "first", "dwell", "5m", end + 5)["values"]), 301)

    def test_midnight_and_restart(self) -> None:
        """跨过上海零点时五分钟窗连续，重启不补旧时段且如实报告可查询区间。"""
        plan = _plan()
        midnight = _START + 8 * 3600
        live = LiveHeat(plan, midnight - 120)
        _fill(live, midnight - 120, midnight + 60)
        self.assertEqual(sum(live.read("a", "first", "dwell", "5m", midnight + 60)["values"]), 180)
        restarted = LiveHeat(plan, midnight + 62)
        _fill(restarted, midnight + 60, midnight + 120)
        short = restarted.read("a", "first", "dwell", "5m", midnight + 120)
        self.assertEqual((short["start"], short["status"], short["values"]), (midnight + 62, "insufficient", []))
        _fill(restarted, midnight + 120, midnight + 125)
        self.assertEqual(sum(restarted.read("a", "first", "dwell", "5m", midnight + 125)["values"]), 63)

    def test_coverage_gap_epoch_and_aging(self) -> None:
        """无观测也要淘汰，读取不能驱动写入。代次切换立即清空上一轮全部时段。"""
        plan = _plan()
        live = LiveHeat(plan, _START)
        _fill(live, _START, _START + 240)
        report = live.read("a", "first", "dwell", "5m", _START + 300)
        self.assertEqual((report["coverage"], sum(report["values"])), (.8, 240))
        self.assertEqual(live.read("a", "first", "dwell", "5m", _START + 305)["status"], "insufficient")
        self.assertEqual(live.read("a", "first", "dwell", "5m", _START + 3900)["status"], "missing")
        _fill(live, _START + 300, _START + 305)
        self.assertEqual(sum(live.read("a", "first", "dwell", "5m", _START + 305)["values"]), 240)
        self.assertEqual(live.read("a", "new", "dwell", "5m", _START + 305)["status"], "missing")
        _fill(live, _START + 305, _START + 365, "new")
        _fill(live, _START, _START + 305)
        fresh = live.read("a", "new", "dwell", "5m", _START + 365)
        self.assertEqual((fresh["start"], sum(fresh["values"])), (_START + 305, 60))
        self.assertEqual(live.read("a", "first", "dwell", "5m", _START + 365)["values"], [])

    def test_masks_empty_and_adjacent_sparse_updates(self) -> None:
        """相邻发布窗口内，一次经过、极短停留、两类禁区值和无效秒都不进入已发布的图。"""
        plan = _plan(exclude=[[[0, 0], [.2, 0], [.2, 1], [0, 1]]],
                     heat_exclude=[[[.8, 0], [1, 0], [1, 1], [.8, 1]]])
        live, channel = LiveHeat(plan, _START), plan.channels["a"]
        for i in range(60):
            live.commit(channel, "first", _START + i, 1., HeatDelta())
        self.assertEqual(live.read("a", "first", "dwell", "5m", _START + 60)["status"], "empty")
        for i in range(60, 65):
            live.commit(channel, "first", _START + i, 1., HeatDelta({15: 1.}, {15: 1}))
        metrics: tuple[Metric, ...] = ("dwell", "passages")
        first = [live.read("a", "first", metric, "5m", _START + 65) for metric in metrics]
        live.commit(channel, "first", _START + 65, 1., HeatDelta({14: .25}, {14: 1}))
        live.commit(channel, "first", _START + 66, 0., HeatDelta({15: 50.}, {15: 10}))
        for i in range(67, 70):
            live.commit(channel, "first", _START + i, 1., HeatDelta({1: 5., 33: 5.}, {1: 1, 33: 1}))
        for old, metric in zip(first, metrics, strict=True):
            report = live.read("a", "first", metric, "5m", _START + 70)
            self.assertEqual(report["values"], old["values"])
            self.assertEqual(sum(report["values"]), 5)
            self.assertIn(1, report["blocked"])
            self.assertIn(33, report["blocked"])
            self.assertAlmostEqual(report["coverage"], 69 / 70)


class LiveIntegrationTests(unittest.TestCase):
    """使用真实事务、单写锁和 Unix 套接字核验跨组件边界。"""

    def setUp(self) -> None:
        """每例使用独立的私有目录，不读取部署配置。"""
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.plan = _plan()
        self.live = LiveHeat(self.plan, _START)
        self.channel = self.plan.channels["a"]

    def test_match_offline_without_heat_writes(self) -> None:
        """旧五分钟桶与实时同窗一致，停写历史热图后仍逐秒提交客流和游标。"""
        path = self.root / "compare.db"
        end = _START + 300
        with Store(path, self.plan.shop, self.plan.gateway) as store:
            _observe(Meter(self.channel, store, _START, end, None), 300)
            with closing(sqlite3.connect(path)) as db:
                previous = db.execute("SELECT * FROM heatmaps").fetchall()
                self.assertEqual(len(previous), 1)
                live = LiveHeat(self.plan, end)
                _observe(Meter(self.channel, store, end, end + 300, None, live=live), 300)
                self.assertEqual(db.execute("SELECT * FROM heatmaps").fetchall(), previous)
            first, second = store.rows(_START, end + 300)
            self.assertEqual(first["person_seconds"], second["person_seconds"])
            self.assertEqual(store.resume("a"), (end + 299, "first.1500"))
        for metric in ("dwell", "passages"):
            offline = read_heat(path, self.plan, "a", metric, "15m", end)
            realtime = live.read("a", "first", metric, "5m", end + 300)
            self.assertEqual(realtime["status"], "ok")
            self.assertEqual(realtime["values"], offline["values"])
            self.assertEqual(realtime["coverage"], offline["coverage"])

    def test_rollback_and_duplicate(self) -> None:
        """未提交的热度不能越过数据库失败，已由其他写者结算的秒也不得重复进入内存。"""
        path = self.root / "trial.db"
        store = self.enterContext(Store(path, self.plan.shop, self.plan.gateway))
        meters = [Meter(self.channel, store, _START, _START + 120, None, live=self.live) for _ in range(3)]
        with closing(sqlite3.connect(path)) as db:
            db.execute("CREATE TRIGGER reject BEFORE INSERT ON progress BEGIN SELECT RAISE(ABORT,'stop'); END")
            with self.assertRaises(sqlite3.IntegrityError):
                _observe(meters[0], 1)
            db.execute("DROP TRIGGER reject")
        self.assertIsNone(store.resume("a"))
        self.assertEqual(self.live.read("a", "first", "dwell", "5m", _START + 60)["status"], "missing")
        _observe(meters[1], 60)
        _observe(meters[2], 60, "duplicate")
        self.assertEqual(sum(self.live.read("a", "first", "dwell", "5m", _START + 60)["values"]), 60)
        self.assertEqual(self.live.read("a", "duplicate", "dwell", "5m", _START + 60)["status"], "missing")

    def test_snapshot_socket_and_revocation(self) -> None:
        """本机同账号短连接仅可读当前计划同版热度，撤权或退出后不可读取。"""
        end = int(time.time()) // 5 * 5
        plan = _plan(end - 120)
        live = LiveHeat(plan, plan.start)
        _fill(live, plan.start, end)
        permission = Event()
        permission.set()
        socket = self.root / "traffic-heat.sock"
        with serve_heat(self.root, live, permission.is_set):
            self.assertEqual(socket.stat().st_mode & 0o777, 0o600)
            report = read_live_heat(self.root, plan, "a", "first", "dwell", "5m")
            self.assertEqual(sum(report["values"]), 120)
            self.assertEqual(read_live_heat(self.root, plan, "a", "new", "dwell", "5m")["status"], "missing")
            for wrong in (replace(plan, shop="other"), replace(plan, gateway="west"),
                          replace(plan, start=plan.start + 1), _plan(plan.start, revision=2)):
                with self.assertRaises(PermissionError):
                    read_live_heat(self.root, wrong, "a", "first", "dwell", "5m")
            with self.assertRaises(PermissionError):
                read_live_heat(self.root, plan, "c", "first", "dwell", "5m")
            permission.clear()
            with self.assertRaises(PermissionError):
                read_live_heat(self.root, plan, "a", "first", "dwell", "5m")
        self.assertFalse(socket.exists())
        with self.assertRaises(OSError):
            read_live_heat(self.root, plan, "a", "first", "dwell", "5m")
