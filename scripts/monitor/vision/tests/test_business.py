"""区域经营证据的数值、存储与时间边界。仅用合成位置、临时数据库和本地跟踪器。"""

import json
import sqlite3
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory
from time import time
from unittest import TestCase
from unittest.mock import patch

from scripts.monitor.vision.business import day_start
from scripts.monitor.vision.contracts import Event, Track
from scripts.monitor.vision.engine import Engine
from scripts.monitor.vision.occupancy import (
    LocalScale,
    Location,
    Observation,
    Reading,
    measure,
)
from scripts.monitor.vision.stability import PreviewBox
from scripts.monitor.vision.store import Store
from scripts.monitor.vision.tests.test_engine import _rule

_A = ((0.32, 0.64), (0.86, 0.64), (0.86, 0.91), (0.32, 0.91))
_B = ((0.12, 0.69), (0.76, 0.69), (0.76, 0.88), (0.12, 0.88))


class ProjectionTests(TestCase):
    def test_visible_range_overlap_and_missing(self):
        areas = {"a": _A, "b": _B}
        p = Location((0.6, 0.78), 0.78, True)
        r = measure(areas, [p, p])
        self.assertEqual(r.counts, {"a": (2, 0), "b": (2, 0)})
        self.assertEqual(len(r.cells), 2)
        # 两端都在外仍可能穿过多边形。保持框不能增加人数与热力。
        r = measure(
            areas,
            [Location((0.6, 0.2), 0.95, True), Location((0.18, 0.74), 0.74, False)],
        )
        self.assertEqual(r.counts, {"a": (0, 1), "b": (0, 2)})
        self.assertEqual(len(r.cells), 1)

    def test_occlusion_never_synthesizes_measurement(self):
        full = Observation((0.38, 0.12, 0.62, 0.83))
        for fps in (3, 5, 10):
            locator = LocalScale()
            for i in range(fps * 2):
                locator.locate(i / fps, [full], gap=False)
            for i in range(fps * 2):
                depth = 0.48 * i / (fps * 2 - 1)
                loc = locator.locate(
                    2 + i / fps,
                    [Observation((0.38, 0.12, 0.62, 0.83 - depth))],
                    gap=False,
                )
                r = measure({"a": _A}, loc)
                self.assertIn(r.counts["a"], [(1, 0), (0, 1)])
            self.assertEqual(r.counts["a"], (0, 1))
            self.assertEqual(locator.locate(5, [], gap=True), [])
            other = locator.locate(6, [Observation((0.4, 0.12, 0.6, 0.3))], gap=False)
            self.assertEqual(other[0].lower, 0.3)


class BusinessTests(TestCase):
    def setUp(self):
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "test.sqlite"
        self.t = day_start(time()) + 300

    def store(self, **kwargs):
        s = Store(
            self.path,
            "shop",
            "c",
            "s",
            kwargs.get("revision", 1),
            "main",
            areas=("a",),
            entrance=kwargs.get("door", True),
            at=self.t,
        )
        self.addCleanup(s.close)
        return s

    def rows(self, sql):
        with closing(sqlite3.connect(self.path)) as db:
            return list(db.execute(sql))

    def sample(self, s, t, n, unknown=0, gap=False, events=()):
        at = self.t + t
        sample = Reading({"a": (n, unknown)}, (17,) * n)
        flush = s.business.observe(at, sample, gap=gap)
        s.record(list(events), at=at, flush=flush)

    def test_intervals_split_at_5min_and_idempotent_close(self):
        s = self.store()
        self.sample(s, -0.3, 2)
        self.sample(s, 0.1, 0)
        self.sample(s, 0.5, 1)
        self.sample(s, 0.9, 1, 1)
        self.sample(s, 10, 0, gap=True)
        self.sample(s, 10.2, 0)
        for _ in range(2):
            s.record([], at=self.t + 10.2, closing=True)
        z = s.business.zone("a")
        self.assertEqual(z["validSeconds"], 1.2)
        self.assertEqual(z["unknownSeconds"], 0.2)
        self.assertEqual(z["occupiedSeconds"], 0.6)
        self.assertEqual(z["emptySeconds"], 0.6)
        self.assertEqual(z["personSeconds"], 0.8)
        self.assertEqual(z["p95"], 2)
        data = self.rows(
            "select start,valid_seconds,person_seconds,count_histogram from zone_occupancy_5m order by start"
        )
        self.assertEqual(len(data), 2)
        for row, expected in zip(
            data, [(self.t - 300, 0.3, 0.4), (self.t, 0.9, 0.4)], strict=True
        ):
            for a, b in zip(row[:3], expected, strict=True):
                self.assertAlmostEqual(a, b, places=5)
            self.assertAlmostEqual(sum(json.loads(row[3]).values()), row[1], places=6)
        self.assertEqual(self.store().business.zone("a"), z)
        self.assertEqual(self.store(revision=2).business.zone("a")["validSeconds"], 0)
        self.assertAlmostEqual(
            self.rows("SELECT sum(valid_seconds) FROM entrance_flow_5m")[0][0],
            1.4,
            places=5,
        )

    def test_reopen_merges_histogram_and_ignores_repeated_source_time(self):
        for lo, hi, n in [(0, 0.5, 2), (0.3, 0.7, 1), (2, 2.5, 0)]:
            s = self.store(door=False)
            self.sample(s, lo, n)
            self.sample(s, hi, n)
            s.record([], at=self.t + hi, closing=True)
        other = self.store(door=False)
        z = other.business.zone("a")
        self.assertEqual((z["personSeconds"], z["validSeconds"]), (1.2, 1.2))
        self.assertEqual(other.business.heat()["dwell"][17], 1.2)
        self.assertEqual(self.rows("select * from entrance_flow_5m"), [])

    def test_zero_valid_is_distinct_from_empty(self):
        s = self.store()
        self.sample(s, 0, 0, 1)
        self.sample(s, 0.3, 0, 1)
        z = s.business.zone("a")
        self.assertIsNone(z["p95"])
        self.assertEqual(z["emptySeconds"], 0)
        self.assertEqual(z["unknownSeconds"], 0.3)
        self.sample(s, 0.5, 0, gap=True)
        self.sample(s, 0.7, 0)
        z = s.business.zone("a")
        self.assertEqual((z["p95"], z["emptySeconds"]), (0, 0.2))

    def test_midnight_no_identity_or_history_leak(self):
        s = self.store()
        self.t = day_start(time())
        self.sample(s, -0.2, 3)
        self.sample(s, 0.2, 3, events=[Event("door", "in", self.t - 0.1)])
        self.sample(s, 0.4, 1, events=[Event("door", "out", self.t + 0.1)])
        self.assertEqual(s.business.zone("a")["personSeconds"], 1)
        s.record([], at=self.t + 0.4, closing=True)
        self.assertEqual(
            self.rows("select entries, exits from entrance_flow_5m order by start"),
            [(1, 0), (0, 1)],
        )
        self.assertEqual(self.store().business.heat()["dwell"][17], 1)
        self.assertEqual(self.rows("select count(*) from heat_5m"), [(2,)])
        for table in ("zone_occupancy_5m", "entrance_flow_5m", "heat_5m"):
            self.assertFalse(
                {"track", "track_id", "frame", "session", "xyxy"}
                & {r[1] for r in self.rows("pragma table_info(" + table + ")")}
            )

    def test_failed_transaction_does_not_publish_or_double_book(self):
        s = self.store()
        self.sample(s, 0, 1)
        self.sample(s, 0.2, 1)
        with closing(sqlite3.connect(self.path)) as db:
            db.execute("""CREATE TRIGGER stop BEFORE INSERT ON heat_5m
                        BEGIN SELECT RAISE(ABORT,'stop'); END""")
            ev = [Event("door", "in", self.t)]
            with self.assertRaises(sqlite3.IntegrityError):
                s.record(ev, at=self.t + 0.3)
            for table in (
                "traffic_buckets",
                "zone_occupancy_5m",
                "heat_5m",
                "entrance_flow_5m",
            ):
                self.assertEqual(self.rows("select count(*) from " + table), [(0,)])
            db.execute("drop trigger stop")
            s.record(ev, at=self.t + 0.3)
            s.record(ev, at=self.t + 0.3)
            self.assertEqual(self.store().business.zone("a")["personSeconds"], 0.2)
            self.assertEqual(self.rows("select entries from entrance_flow_5m"), [(1,)])

    def test_renumbering_and_real_source_gaps(self):
        def run(change):
            with closing(
                Engine(_rule(), self.path, str(change), offline=True)
            ) as engine:
                for i in range(31):
                    observed = [
                        PreviewBox(
                            Track(
                                1 + i * 3 + j if change else j,
                                (0.53, 0.1, 0.72, 0.8),
                                0.9,
                            ),
                            True,
                        )
                        for j in range(2)
                    ]
                    with patch.object(
                        engine._preview, "update", return_value=(observed, {"hall": 0})
                    ):
                        result = engine.observe(i / 5 + int(i >= 15) * 10, [])
                return result["summary"]["zones"][0]["occupancy"]

        z = run(False)
        self.assertEqual(z, run(True))
        self.assertEqual(z["personSeconds"], 11.6)
        self.assertEqual(z["validSeconds"], 5.8)
        self.assertEqual(z["elapsedSeconds"], 16)
