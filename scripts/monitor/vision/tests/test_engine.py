"""验证单镜业务口径、真实 ByteTrack 关联与 SQLite 恢复，使用合成轨迹，不访问网络。"""

import sqlite3
import tempfile
import unittest
from pathlib import Path
from time import time

from scripts.monitor.vision.contracts import HIGH, WIDTH, Box, Door, Polygon, Track
from scripts.monitor.vision.engine import Engine
from scripts.monitor.vision.geometry import validate_door, validate_polygon
from scripts.monitor.vision.heat import HeatGrid
from scripts.monitor.vision.rules import Gate
from scripts.monitor.vision.store import day_start
from scripts.monitor.vision.visits import Visits

# 门内同时作为统计区，门线只有中间 80% 可通行。
_INSIDE: Polygon = ((0.51, 0.0), (1.0, 0.0), (1.0, 1.0), (0.51, 1.0))
_OUTSIDE: Polygon = ((0.0, 0.0), (0.49, 0.0), (0.49, 1.0), (0.0, 1.0))
_DOOR = Door(((0.5, 0.1), (0.5, 0.9)), _INSIDE, _OUTSIDE)


def _track(x: float, y: float = 0.7, key: int = 1) -> Track:
    """给出足点已知的实测框，便于单独验证几何与规则。"""
    return Track(key, (x - 0.05, y - 0.4, x + 0.05, y), 0.9)


def _box(x: float, score: float = 0.97) -> Box:
    """构造连续相交的像素框，用于真实关联及日界测试。"""
    return (x * WIDTH - 82, 5.0, x * WIDTH + 82, 201.0, score)


def _rule(revision: int = 1) -> dict[str, object]:
    """为真实引擎提供和 Web 标定契约一致的门线与统计区。"""
    return {
        "cameraId": "A",
        "sourceId": "aisle",
        "revision": revision,
        "enabled": True,
        "fps": 5,
        "quality": "main",
        "door": {
            "line": [list(p) for p in _DOOR.line],
            "inside": [list(p) for p in _INSIDE],
            "outside": [list(p) for p in _OUTSIDE],
        },
        "zones": [
            {"key": "hall", "label": "店内", "polygon": [list(p) for p in _INSIDE]}
        ],
    }


class RuleTests(unittest.TestCase):
    """通过少量精确时刻覆盖门线、区域、弱观察与中断。"""

    def test_reject_ambiguous_geometry(self) -> None:
        """自交、回折、无效点或同侧确认区必须在配置加载时拒绝。"""
        for points in (
            ((0.0, 0.0), (0.9, 0.9), (0.0, 1.0), (1.0, 0.0)),
            ((0.0, 0.0), (0.9, 0.0), (0.4, 0.0), (1.0, 1.0)),
            ((0.0, 0.0), (1.0, 0.0), (float("nan"), 1.0)),
        ):
            with self.assertRaises(ValueError):
                validate_polygon(points)
        with self.assertRaises(ValueError):
            validate_door(Door(_DOOR.line, _INSIDE, _INSIDE))

    def test_gate_rejects_turn_back_bypass_and_unknown_interval(self) -> None:
        """触线、折返、从端点外绕行、观测丢失期间换侧均不能记为过门。"""
        for path, y, gap in (
            ([0.4, 0.4, 0.5, 0.4, 0.4], 0.7, False),
            ([0.4, 0.4, 0.6, 0.4, 0.4], 0.7, False),
            ([0.4, 0.4, 0.6, 0.6], 0.95, False),
            ([0.4, 0.4, 0.6, 0.6], 0.9, False),
            ([0.4, 0.4, 0.6, 0.6], 0.7, True),
        ):
            rules = Gate(_DOOR)
            for i, x in enumerate(path):
                events = rules.update(i / 5, [_track(x, y)], gap=gap and i == 2)
                self.assertFalse(any(e.kind in ("in", "out") for e in events))

    def test_opposite_directions_and_exact_contact(self) -> None:
        """两人同时反向穿越，在线上停一帧也分别记录一次真实触线时刻。"""
        rules = Gate(_DOOR)
        events = []
        for i, x in enumerate([0.4, 0.4, 0.5, 0.6, 0.6, 0.6]):
            emitted = rules.update(i / 5, [_track(x), _track(1 - x, key=2)], gap=False)
            events.extend(emitted)
        self.assertEqual([(e.kind, e.at) for e in events], [("in", 0.4), ("out", 0.4)])

    def test_dwell_separates_estimated_seconds(self) -> None:
        """短时同区缺口仅在强观测恢复后补入同次访问，估计时长单列。"""
        rules = Visits({"hall": _INSIDE})
        events = []
        for i, x in enumerate([0.3, 0.3, 0.55, 0.6, None, None, 0.6, 0.6, 0.44, 0.35]):
            _, emitted = rules.update(i / 5, [_track(x)] if x else [], gap=False)
            events.extend(emitted)
        self.assertEqual([e.kind for e in events], ["enter", "dwell"])
        self.assertAlmostEqual(events[-1].seconds, 1.2)
        self.assertAlmostEqual(events[-1].estimated, 0.6)

    def test_interrupted_or_partial_visit_is_not_complete(self) -> None:
        """首次已在区内、遮挡时离开、超时和关闭时仍在场的片段只能标记截断。"""
        for path in (
            [0.6, 0.6, 0.3, 0.3],
            [0.3, 0.3, 0.55, 0.6, None, 0.3, 0.3],
            [0.3, 0.3, 0.55, 0.6, *([None] * 7), 0.3, 0.3],
            [0.3, 0.3, 0.55, 0.6],
        ):
            rules = Visits({"hall": _INSIDE})
            events = []
            for i, x in enumerate(path):
                _, emitted = rules.update(i / 5, [_track(x)] if x else [], gap=False)
                events.extend(emitted)
            events.extend(rules.close())
            self.assertEqual(
                [e.kind for e in events],
                ["cut"] if path[0] == 0.6 else ["enter", "cut"],
            )

    def test_heat_respects_time_and_gap(self) -> None:
        """人秒基于时间差；两人同格贡献两份时长，越过缺口不推断连续运动。"""
        grid = HeatGrid()
        for at, x, gap in [
            (0.0, 0.2, False),
            (0.2, 0.2, False),
            (0.5, 0.4, False),
            (0.8, 0.4, False),
            (3.0, 0.7, True),
            (3.2, 0.7, False),
        ]:
            grid.update(at, [_track(x), _track(x, key=2)], gap=gap)
        heat = grid.snapshot()
        self.assertAlmostEqual(heat["validSeconds"], 1.0)
        self.assertAlmostEqual(sum(heat["dwell"]), 2.0)
        self.assertEqual(sum(heat["passages"]), 2)
        self.assertEqual(len(heat["dwell"]), 680)

    def test_heat_cuts_through_oldest_sample(self) -> None:
        """滑动五分钟窗口的左边界落在样本间时也只计有效时间。"""
        grid = HeatGrid()
        for i in range(1502):
            grid.update(i / 5, [_track(0.4)], gap=False)
        grid.update(300.25, [_track(0.4)], gap=False)
        self.assertAlmostEqual(sum(grid.snapshot()["dwell"]), 300.0)
        grid.update(605.0, [], gap=True)
        self.assertAlmostEqual(grid.snapshot()["validSeconds"], 0.0)
        self.assertAlmostEqual(sum(grid.snapshot()["dwell"]), 0.0)


class EngineTests(unittest.TestCase):
    """真实依赖与持久化验收，不替换检测后处理或跟踪库。"""

    def setUp(self) -> None:
        """各用例拥有独立临时库并在关闭所有连接后删除。"""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.path = Path(directory.name) / "test.sqlite"

    def engine(
        self, shop: str = "shop", revision: int = 1, *, offline: bool = False
    ) -> Engine:
        """模拟同一设备的首次启动、重启、换店和重新标定。"""
        engine = Engine(_rule(revision), self.path, shop, offline=offline)
        self.addCleanup(engine.close)
        return engine

    def test_restart_restores_aggregates_not_tracks(self) -> None:
        """入口方向、访问和完成时长跨重启恢复，门店与标定修订隔离。"""
        engine = self.engine()
        today = day_start(time()) + 60
        for i, x in enumerate(
            [
                0.3,
                0.31,
                0.32,
                0.33,
                0.37,
                0.45,
                0.55,
                0.6,
                0.65,
                0.65,
                0.6,
                0.55,
                0.45,
                0.4,
            ]
        ):
            frame = engine.observe(today + i / 5, [_box(x)])
        self.assertNotIn("events", frame)
        self.assertEqual(len(frame["boxes"]), 1)
        self.assertTrue(all(0 <= n <= 1 for n in frame["boxes"][0]["xyxy"]))
        engine.close()
        reopened = self.engine().snapshot()
        totals = reopened["summary"]
        self.assertEqual(reopened["boxes"], [])
        self.assertEqual(
            (totals["current"], totals["entries"], totals["exits"]), (0, 1, 1)
        )
        self.assertEqual(totals["zones"][0]["visits"], 1)
        self.assertAlmostEqual(totals["zones"][0]["dwellSeconds"], 1.2, places=5)
        self.assertEqual(self.engine("other").snapshot()["summary"]["entries"], 0)
        self.assertEqual(self.engine(revision=2).snapshot()["summary"]["entries"], 0)
        with sqlite3.connect(self.path) as db:
            self.addCleanup(db.close)
            self.assertEqual(
                db.execute("SELECT sum(total) FROM traffic_buckets").fetchone()[0], 4
            )

    def test_reduced_cadence(self) -> None:
        """限频边界不跨段积分，稳定后低频仍有有效热力与观察时间。"""
        engine = self.engine()
        engine.observe(0, [])
        engine.observe(0.2, [])
        engine.observe(0.7, [], reduced=True)
        engine.observe(1.2, [], reduced=True)
        engine.observe(2.2, [], reduced=True)
        engine.observe(2.4, [])
        tail = engine.observe(2.6, [])
        self.assertAlmostEqual(tail["heat"]["validSeconds"], 0.9)

    def test_observation_quality_and_source_clock(self) -> None:
        """可信的弱观测可以续显，历史仍按缺测处理；异常时钟不产生补帧。"""
        engine = self.engine(offline=True)
        for i in range(4):
            view = engine.observe(i / 5, [_box(0.6)])
        self.assertEqual(view["summary"]["current"], 1)
        self.assertTrue(view["boxes"][0]["counted"])
        self.assertTrue(Track(1, (0, 0, 1, 1), HIGH).counted)
        weak = engine.observe(0.8, [_box(0.6, HIGH - 0.1)])
        self.assertEqual(weak["boxes"][0]["trackId"], view["boxes"][0]["trackId"])
        self.assertTrue(weak["boxes"][0]["counted"])
        self.assertEqual(weak["boxes"][0]["state"], "weak")
        self.assertEqual(weak["summary"]["current"], 1)
        for timestamp in (0.8, 0.1, float("nan")):
            with self.assertRaises(ValueError):
                engine.observe(timestamp, [])
        after = engine.observe(10.0, [])
        self.assertEqual(after["boxes"], [])
        self.assertAlmostEqual(after["heat"]["validSeconds"], 0.8)
        self.assertEqual([event["kind"] for event in after["events"]], ["cut"])

    def test_event_day_is_crossing_day(self) -> None:
        """跨日后才确认的过门人次回填实际过门日，避免落到确认日。"""
        engine = self.engine()
        midnight = day_start(time())
        for i, x in enumerate([0.3, 0.31, 0.32, 0.37, 0.45, 0.55, 0.6]):
            frame = engine.observe(midnight - 1.15 + i / 5, [_box(x)])
        self.assertEqual(frame["summary"]["entries"], 0)
        engine.close()
        yesterday = self.engine().observe(midnight - 0.05, [])
        self.assertEqual(yesterday["summary"]["entries"], 1)
