"""跨视角、尺度、采样周期和统计版本的回归。坐标均为合成，数据库仅在临时目录。"""

import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time
from unittest import TestCase

from scripts.monitor.vision.contracts import Event, Track
from scripts.monitor.vision.engine import Engine
from scripts.monitor.vision.store import Store, day_start
from scripts.monitor.vision.tests.test_engine import _box, _rule
from scripts.monitor.vision.visits import Visits

_ZONE = ((0.1, 0.45), (0.9, 0.45), (0.9, 0.95), (0.1, 0.95))


def person(y: float, scale: float = 1.0, score: float = 0.9, ident: int = 1) -> Track:
    w, h = 0.06 * scale, 0.23 * scale
    return Track(ident, (0.5 - w, y - h, 0.5 + w, y), score)


class VisitTests(TestCase):
    """事件按首次可信越界回填，已展示的时间与入账结果分别核对。"""

    def test_motion_and_frame_rate(self) -> None:
        """两帧的边界抖动不会拆开停留，真正离区并返回仍产生两段访问。"""
        for rate in (3, 5, 10):
            for scale in (0.45, 1, 1.6):
                with self.subTest(rate=rate, scale=scale):
                    visits = Visits({"aisle": _ZONE})
                    events = []
                    for i in range(-rate, 16 * rate):
                        inside = 0 <= i < 6 * rate or 8 * rate <= i < 15 * rate
                        y = 0.45 + (0.02 if inside else -0.055) * scale
                        if inside and 3 * rate <= i < 3 * rate + 2:
                            y = 0.45 - 0.01 * scale
                        _, batch = visits.update(
                            100 + i / rate, [person(y, scale)], gap=False
                        )
                        events.extend(batch)
                    self.assertEqual(
                        [e.kind for e in events], ["enter", "dwell", "enter", "dwell"]
                    )
                    self.assertEqual(
                        [e.seconds for e in events if e.kind == "dwell"], [6, 7]
                    )
                    self.assertEqual(visits.close(), [])

    def test_large_step_is_not_motion(self) -> None:
        """姿态突变后短暂原地停留或反向微动，不等价于连续离场。"""
        for fps in (3, 5, 10):
            visits = Visits({"s": _ZONE})
            events = []
            for i in range(-fps, 6 * fps + 1):
                y = 0.63 if 0 <= i < 5 * fps else 0.35
                if 2 * fps <= i < 2 * fps + max(2, round(0.4 * fps)):
                    y = 0.43 + (i % 2) * 0.001
                _, batch = visits.update(i / fps, [person(y)], gap=False)
                events.extend(batch)
            self.assertEqual([e.kind for e in events], ["enter", "dwell"])
            self.assertAlmostEqual(events[-1].seconds, 5)

    def test_ten_minutes(self) -> None:
        """周期性低置信度不另起访问。同区恢复后才累计，并保留明确的估计部分。"""
        visits = Visits({"seat": _ZONE})
        events = []
        for i in range(-6, 1806):
            weak = 0 < i < 1797 and i % 6 == 3
            t = person(0.61 if 0 <= i < 1800 else 0.35, score=0.38 if weak else 0.9)
            _, batch = visits.update(i / 3, [t], gap=False)
            events.extend(batch)
            if i == 3:
                self.assertEqual(visits.active["seat"][0]["seconds"], 0.667)
                self.assertEqual(visits.active["seat"][0]["estimatedSeconds"], 0)
            if i == 4:
                self.assertEqual(visits.active["seat"][0]["estimatedSeconds"], 0.667)
        self.assertEqual([e.kind for e in events], ["enter", "dwell"])
        self.assertAlmostEqual(events[1].seconds, 600)
        self.assertAlmostEqual(events[1].estimated, 299 * 2 / 3)

    def test_partial_and_interruption(self) -> None:
        """首见在场只显示下限，切代前后同一编号也不能拼接。"""
        visits = Visits({"a": _ZONE, "b": _ZONE})
        for at in (0, 0.2, 0.4):
            counts, events = visits.update(at, [person(0.65)], gap=False)
            self.assertEqual(counts, {"a": 1, "b": 1})
            self.assertTrue(visits.active["a"][0]["partial"])
            self.assertEqual(events, [])
        _, events = visits.update(0.6, [person(0.65)], gap=True)
        self.assertEqual([e.kind for e in events], ["cut", "cut"])
        self.assertEqual(visits.active["b"][0]["seconds"], 0)
        self.assertEqual(len(visits.close()), 2)
        self.assertEqual(visits.close(), [])

    def test_nested_upper_body_does_not_cross(self) -> None:
        """上身框的底边落到区外时冻结时间，整身恢复后最多结算一次。"""
        visits = Visits({"a": _ZONE})
        normal = person(0.56)
        upper = Track(1, (0.44, 0.33, 0.56, 0.41), 0.84)
        events = []
        for i in range(-4, 19):
            t = normal if 0 <= i < 15 else person(0.34)
            _, batch = visits.update(i / 5, [upper if 5 <= i < 8 else t], gap=False)
            events.extend(batch)
        self.assertEqual([e.kind for e in events], ["enter", "dwell"])
        self.assertAlmostEqual(events[1].seconds, 3)
        self.assertAlmostEqual(events[1].estimated, 0.8)

    def test_visible_cap_and_unknown_observations(self) -> None:
        """人数不随显示上限截断，超出可见集合的轨迹不下发明细。"""
        visits = Visits({"a": _ZONE})
        rows = [person(0.61, ident=i) for i in range(1, 205)]
        counts, _ = visits.update(1, rows, gap=False)
        self.assertEqual(counts["a"], 204)
        self.assertEqual(len(visits.active["a"]), 200)
        counts, _ = visits.update(1.2, [], gap=False)
        self.assertEqual(counts["a"], 0)
        self.assertFalse(visits.active["a"])
        _, events = visits.update(4, rows, gap=False)
        self.assertEqual(len(events), 204)
        self.assertEqual({e.kind for e in events}, {"cut"})


class BucketTests(TestCase):
    """重试、跨日、升级与恢复都使用独立临时库。"""

    def test_same_timestamp_and_day(self) -> None:
        """同刻两人各进一次，重投整批不能再计；完成与估计按实际完成日分桶。"""
        midnight = day_start(time())
        with (
            TemporaryDirectory() as d,
            closing(Store(Path(d) / "s.sqlite", "shop", "a", "a", 1, "main")) as db,
        ):
            batch = [Event("seat", "enter", midnight - 3)] * 2
            self.assertTrue(db.record(batch, at=midnight - 2))
            self.assertFalse(db.record(batch, at=midnight - 2))
            db.record([Event("seat", "dwell", midnight + 4, 7, 0.7)], at=midnight + 5)
            self.assertEqual(
                db.totals(midnight - 86400), {("seat", "roi2.enter"): (2, 0)}
            )
            self.assertEqual(
                db.totals(midnight),
                {("seat", "roi2.dwell"): (1, 7), ("seat", "roi2.estimated"): (1, 0.7)},
            )

    def test_upgrade_and_restart(self) -> None:
        """旧统计不重写，已确认的门线原值可用，新访问及估计秒数跨重启恢复。"""
        start = day_start(time())
        with TemporaryDirectory() as d:
            path = Path(d) / "traffic.sqlite"
            with closing(Engine(_rule(), path, "shop")):
                pass
            rows = [
                ("hall", "enter", 8, 0),
                ("hall", "dwell", 6, 27),
                ("door", "in", 1, 0),
            ]
            with closing(sqlite3.connect(path)) as db:
                db.executemany(
                    "INSERT INTO traffic_buckets VALUES ('shop','A','aisle',1,'main',?,?,?,?,?)",
                    [(start, *row) for row in rows],
                )
                db.commit()
            with closing(Engine(_rule(), path, "shop")) as e:
                before = e.snapshot()["summary"]
                self.assertEqual(before["entries"], 1)
                self.assertEqual(before["zones"][0]["entries"], 0)
                for i, x in enumerate(
                    [
                        0.3,
                        0.31,
                        0.32,
                        0.37,
                        0.45,
                        0.55,
                        0.60,
                        0.65,
                        0.65,
                        0.65,
                        0.65,
                        0.6,
                        0.55,
                        0.45,
                        0.4,
                        0.35,
                        0.3,
                    ]
                ):
                    e.observe(start + 10 + i / 5, [_box(x, 0.38 if i == 9 else 0.92)])
                current = e.snapshot()["summary"]["zones"][0]
                self.assertEqual(current["entries"], 1)
                self.assertEqual(current["visits"], 1)
                self.assertAlmostEqual(current["estimatedSeconds"], 0.4, places=5)
                self.assertAlmostEqual(current["dwellSeconds"], 1.6, places=5)
            with closing(Engine(_rule(), path, "shop")) as e:
                restored = e.snapshot()["summary"]["zones"][0]
                self.assertEqual(restored, current)
                self.assertEqual(
                    restored["legacy"], {"entries": 8, "visits": 6, "dwellSeconds": 27}
                )
