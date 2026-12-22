"""单镜热力回归。使用合成观测和真实临时 SQLite 校验计量、授权、游标与 Web 交付边界。"""

import io
import sqlite3
import unittest
from contextlib import closing
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory

from traffic.aggregate import Meter
from traffic.config import Plan, parse_plan
from traffic.heat import HeatGrid, read_heat
from traffic.store import Store
from traffic.types import HEAT_HEIGHT as HEIGHT
from traffic.types import HEAT_WIDTH as WIDTH
from traffic.types import HeatDelta, Track

_START = 1_800_000_000  # UTC 08:00 的五分钟桶开头。


def _plan(**options: object) -> Plan:
    """四天的固定合成授权用于核对当前窗口和历史参考，不涉及现场目录。"""
    return parse_plan({"shop": "demo", "gateway": "local", "start": _START, "end": _START + 4 * 86400,
                       "channels": [{"id": "a", "source_id": "entry", "authorized": True, "revision": 1,
                                     "size": [1280, 720], "heatmap": True,
                                     "position_regions": [[[0, 0], [1, 0], [1, 1], [0, 1]]], **options}]})


def _foot(x: float, y: float = 2.5, key: int = 1, score: float = .9) -> Track:
    """以网格坐标构造脚点，人体框中心在其上方，确保算法使用框底而非中心。"""
    return Track(key, (x*16 - 4, y*16 - 26, x*16 + 4, y*16), score, position_valid=True)


class HeatGridTests(unittest.TestCase):
    """验证同路可见观测的驻留积分和离格确认，不依赖持续轨迹或固定帧率。"""

    def test_passages(self) -> None:
        """边界抖动、折返、快走、漏检、换号、跨秒和断流均不额外补计。"""
        g = HeatGrid(())
        for tick, x in enumerate([1.5, 1.99, 2.02, 2.08, 2.4, 1.6, 2.5]):
            g.observe(tick / 5, [_foot(x)])
        self.assertEqual(g.finish_second(reset=False).passages, {})
        g.observe(1.4, [_foot(2.6)])
        g.observe(1.6, [_foot(1.6)])
        g.observe(1.8, [_foot(1.4)])
        self.assertEqual(g.finish_second(reset=False).passages, {2 * WIDTH + 2: 1, 2 * WIDTH + 1: 1})
        # 一帧一格，离开上一格后确认中间的已观测位置。跳过的第四格不补计。
        g.observe(2., [_foot(2.5)])
        g.observe(2.2, [_foot(3.5)])
        g.observe(2.4, [_foot(5.5)])
        self.assertEqual(g.finish_second(reset=True).passages, {2 * WIDTH + 2: 1, 2 * WIDTH + 3: 1})
        for tick, points in enumerate([[_foot(9.)], [_foot(9.)], [_foot(8.)], [], [_foot(7.)],
                                       [_foot(7.)], [_foot(6., key=2)], [_foot(6., key=2)]]):
            g.observe(3 + tick/5, points)
        self.assertEqual(g.finish_second(reset=True).passages, {})

    def test_mask_and_boundary(self) -> None:
        """遮挡边界一并剔除，最右下角归入末格，多个可见人员分别贡献人秒。"""
        g = HeatGrid((((0., 0.), (.5, 0.), (.5, 1.), (0., 1.)),))
        g.observe(0., [_foot(1.5), _foot(17., key=2), _foot(34., 20., 3), _foot(33.9, 19.9, 4)])
        g.integrate(.25)
        self.assertEqual(g.finish_second(reset=True).dwell, {WIDTH * HEIGHT - 1: .5})
        g.integrate(.9)
        self.assertFalse(g.finish_second(reset=True).dwell)


class HeatWindowTests(unittest.TestCase):
    """只读监控桥查询真实数据表，覆盖授权、五分钟时间窗、缺测和小样本。"""

    def setUp(self) -> None:
        """绑定一版授权计划和一组独立的真实仓储文件。"""
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.path = Path(tmp.name) / "visits #1.sqlite"
        self.plan = _plan()
        self.channel = self.plan.channels["a"]
        self.store = self.enterContext(Store(self.path, "demo", "local"))
        self.store.bind("a", 1, self.channel.fingerprint, _START)

    def write(self, offset: int, delta: HeatDelta) -> bool:
        """逐秒写入匿名稀疏数据，与视野计量共享游标。"""
        return self.store.write("a", self.channel.version, _START + offset, str(offset), self.channel.kinds,
                                valid=1., supplied=True, person_seconds={self.channel.view: sum(delta.dwell.values())},
                                heat=delta)

    def test_permissions_and_default_off(self) -> None:
        """没有单独开启时仍兼容原计划；陌生门店、未知口径和不在授权时段的请求失败。"""
        for option in (1, "true", None):
            with self.assertRaises(ValueError):
                _plan(heatmap=option)
        off = _plan(heatmap=False)
        old = off.channels["a"]
        with Store(self.path.with_name("old.db"), "demo", "local") as store:
            meter = Meter(old, store, _START, _START+1, None)
            self.assertIsNone(meter.heat)
        now = _START + 900
        self.assertEqual(read_heat(self.path, off, "a", "dwell", "15m", now)["status"], "disabled")
        for bad in (replace(self.plan, shop="other"), replace(self.plan, gateway="remote")):
            with self.assertRaises(PermissionError):
                read_heat(self.path, bad, "a", "dwell", "15m", now)
        for when in (_START-1, self.plan.scheduled_end()):
            with self.assertRaises(PermissionError):
                read_heat(self.path, self.plan, "a", "dwell", "15m", when)
        with self.assertRaises(PermissionError):
            read_heat(self.path, self.plan, "b", "dwell", "15m", now)
        self.assertRaises(ValueError, read_heat, self.path, self.plan, "a", "count", "15m", now)
        self.assertRaises(ValueError, read_heat, self.path, self.plan, "a", "dwell", "5s", now)
        missing = self.path.with_name("missing")
        self.assertEqual(read_heat(missing, self.plan, "a", "dwell", "15m", now)["status"], "missing")
        self.assertFalse(missing.exists())

    def test_transaction_duplicate_and_version(self) -> None:
        """事务尾部失败不漏写；重放相同计划秒不重复。换版后旧版也不能查询旧热图。"""
        data = HeatDelta({1: 1.}, {1: 2})
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("CREATE TRIGGER fail_heat BEFORE INSERT ON progress BEGIN SELECT RAISE(ABORT,'stop'); END")
            with self.assertRaises(sqlite3.IntegrityError):
                self.write(0, data)
            self.assertEqual(db.execute("SELECT COUNT(*) FROM heatmaps").fetchone(), (0,))
            db.execute("DROP TRIGGER fail_heat")
        with self.assertRaises(ValueError):
            self.write(0, HeatDelta({WIDTH * HEIGHT: 1.}))
        self.assertEqual(self.store.pending(), 0)
        self.assertIsNone(self.store.resume("a"))
        for i in range(300):
            self.write(i, data)
        self.assertFalse(self.write(299, data))
        now = _START + 300
        self.assertEqual(read_heat(self.path, self.plan, "a", "dwell", "15m", now)["values"][1], 300)
        self.assertEqual(read_heat(self.path, self.plan, "a", "passages", "15m", now)["values"][1], 600)
        log = io.StringIO()
        self.store.export(_START, now, log)
        self.assertNotIn("passages", log.getvalue())
        self.assertNotIn("heat", log.getvalue())
        new = _plan(revision=2)
        self.store.bind("a", 2, new.channels["a"].fingerprint, now)
        for plan in (self.plan, new):
            self.assertEqual(read_heat(self.path, plan, "a", "dwell", "15m", now)["status"], "missing")

    def test_coverage_empty_small_and_actual_windows(self) -> None:
        """首个未结束桶、空窗、低覆盖、小样本和空场不能混淆；按计划窗口而非行数算覆盖。"""
        now = _START + 300
        for i in range(60):
            self.write(i, HeatDelta())
        pending = read_heat(self.path, self.plan, "a", "dwell", "15m", now - 1)
        self.assertEqual((pending["start"], pending["end"], pending["status"]), (_START, _START, "missing"))
        short = read_heat(self.path, self.plan, "a", "dwell", "15m", now)
        self.assertEqual((short["status"], short["coverage"], short["values"]), ("insufficient", .2, []))
        for i in range(60, 299):
            self.write(i, HeatDelta())
        self.assertEqual(read_heat(self.path, self.plan, "a", "dwell", "15m", now)["status"], "empty")
        self.write(299, HeatDelta({4: .25}, {5: 1, 7: 1, 8: 1}))
        for metric in ("dwell", "passages"):
            small = read_heat(self.path, self.plan, "a", metric, "15m", now)
            self.assertEqual((small["status"], small["values"]), ("insufficient", []))
        later = read_heat(self.path, self.plan, "a", "dwell", "15m", now+900)
        self.assertEqual((later["start"], later["end"], later["status"]), (now, now+900, "missing"))

    def test_reference_and_local_midnight(self) -> None:
        """历史参考使用相同时段已合格且同版本的格值。北京时间零点开始新的今日窗口。"""
        for i in range(1800):
            day = i // 900
            self.write(i % 900 + day * 86400, HeatDelta({i % 10: (day+1.)}))
        cold = read_heat(self.path, self.plan, "a", "dwell", "15m", _START+930)
        self.assertIsNone(cold["reference"])
        current = read_heat(self.path, self.plan, "a", "dwell", "15m", _START+86400+930)
        self.assertEqual((sum(current["values"]), current["reference"]), (1800, 90.))
        midnight = _START + 8 * 3600
        today = read_heat(self.path, self.plan, "a", "dwell", "today", midnight + 420)
        self.assertEqual((today["start"], today["end"], today["status"]), (midnight, midnight+300, "missing"))

    def test_heat_exclude_validation_and_version(self) -> None:
        """不可通行区使用遮蔽区相同的几何约束，增删必须升版。"""
        polygon = [[0., 0.], [.5, 0.], [.5, 1.], [0., 1.]]
        bad: object
        for bad in (None, {}, [polygon] * 17, [polygon[:2]], [polygon + [[1.1, .5]]],
                    [[polygon[0], polygon[2], polygon[1], polygon[3]]]):
            with self.subTest(value=bad), self.assertRaises(ValueError):
                _plan(heat_exclude=bad)
        self.assertEqual(self.channel.heat_exclude, ())
        changed = _plan(heat_exclude=[polygon]).channels["a"]
        with self.assertRaises(ValueError):
            self.store.bind("a", changed.revision, changed.fingerprint, _START)

    def test_masked_cells_filtered_before_delivery(self) -> None:
        """隐私区和热度专属排除区都清零，未被观测过的格同样禁止平滑穿越。"""
        plan = _plan(revision=2, exclude=[[[0., 0.], [.5, 0.], [.5, 1.], [0., 1.]]],
                     heat_exclude=[[[.65, 0.], [.75, 0.], [.75, 1.], [.65, 1.]]])
        self.channel = plan.channels["a"]
        self.store.bind("a", 2, self.channel.fingerprint, _START)
        for i in range(300):
            self.write(i, HeatDelta({0: 1., 23: 1., 32: 2.}))
        report = read_heat(self.path, plan, "a", "dwell", "1h", _START+300)
        self.assertEqual((report["values"][0], report["values"][23], report["values"][32]), (0, 0, 600))
        self.assertIn(1, report["blocked"])
        self.assertIn(24, report["blocked"])
        self.assertNotIn(32, report["blocked"])

    def test_raw_person_seconds_quality_and_cross_bucket(self) -> None:
        """5/10 fps 的可靠双人场景在两桶内守恒。缺测不进入热度，跨秒尾段不外推。"""
        for fps in (5, 10):
            c = _plan(fps=fps).channels["a"]
            path = self.path.with_name(f"{fps}.db")
            first = _START+298
            with Store(path, "demo", "local") as store:
                meter = Meter(c, store, first, first + 4, None)
                for i in range(4*fps):
                    at = first + i/fps
                    meter.advance(at, contiguous=True)
                    meter.quality["supplied_frames"] += 1
                    if i//fps == 1:
                        meter.quality["degraded"] = 1
                    meter.observe(at, [_foot(10.5), _foot(10.5, key=2), _foot(12, key=-1)])
                meter.advance(first + 4, contiguous=True)
                views = store.rows(first, first+4)
                rows = Store.heat_windows(path, "demo", "local", "a", c.revision, c.fingerprint,
                                          [(_START, _START+300), (_START+300, _START+600)], passages=False)
                self.assertEqual(len(rows), 2)
                for (valid, cells), view, seconds in zip(rows, views, (1., 2.), strict=True):
                    self.assertAlmostEqual(valid, seconds)
                    self.assertEqual(list(cells), [2 * WIDTH + 10])
                    self.assertAlmostEqual(sum(cells.values()), 2 * seconds)
                    self.assertEqual(sum(cells.values()), view["person_seconds"])
