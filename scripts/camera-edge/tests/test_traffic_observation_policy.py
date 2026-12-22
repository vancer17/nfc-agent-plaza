"""观测证据、会话记忆及分项缺测。只使用明确声明位置依据的数值夹具。"""

import io
import json
import unittest
from math import inf, nan
from pathlib import Path
from tempfile import TemporaryDirectory

from traffic.aggregate import Meter
from traffic.config import Plan, parse_plan
from traffic.heat import HeatGrid
from traffic.rules import Rules
from traffic.store import Store
from traffic.types import Door, Track, Zone

_START = 1_800_000_000
_FULL = [[0, 0], [1, 0], [1, 1], [0, 1]]
_LEFT = ((0., 0.), (.4, 0.), (.4, 1.), (0., 1.))
_RIGHT = ((.6, 0.), (1., 0.), (1., 1.), (.6, 1.))
_ZONE = Zone("shelf", ((.5, 0.), (1., 0.), (1., 1.), (.5, 1.)))
_DOOR = Door("main", ((.5, .1), (.5, .9)), _LEFT, _RIGHT)


def _plan(**options: object) -> Plan:
    """计划缺省不声明位置依据，调用者必须显式提供核准区域。"""
    return parse_plan({
        "shop": "demo", "gateway": "local", "start": _START, "end": _START + 20,
        "channels": [{"id": "a", "source_id": "cam-a", "authorized": True, "revision": 1,
                      "size": [848, 480], "heatmap": True,
                      "zones": [{"key": _ZONE.key, "polygon": [list(p) for p in _ZONE.polygon]}],
                      **options}],
    })


def _track(x: float = .7, *, score: float = .9, position: bool = True, identity: int = 1) -> Track:
    """合成框的脚点由夹具明确指定，位置可靠性与置信度互不替代。"""
    return Track(identity, (x * 544 - 8, 100., x * 544 + 8, 160.), score, position_valid=position)


class PolicyConfigTests(unittest.TestCase):
    """独立秒预算和位置依据必须校验并参与配置指纹。"""

    def test_defaults_and_independent_memory(self) -> None:
        c = _plan().channels["a"]
        self.assertEqual((c.position_regions, c.track_memory_seconds, c.visit_memory_seconds), ((), 1., 1.))
        c = _plan(track_memory_seconds=2.5, visit_memory_seconds=.6).channels["a"]
        self.assertEqual((c.track_memory_seconds, c.visit_memory_seconds), (2.5, .6))

    def test_invalid_memory_and_position(self) -> None:
        for name in ("track_memory_seconds", "visit_memory_seconds"):
            for value in (True, None, "1", -1, 0, .1, 11, inf, nan):
                with self.subTest(name=name, value=value), self.assertRaises(ValueError):
                    _plan(**{name: value})
        region: object
        for region in (None, {}, [_FULL] * 17, [[[0, 0], [1, 1]]], [[[0, 0], [1, 1], [1, 0], [0, 1]]]):
            with self.subTest(value=region), self.assertRaises(ValueError):
                _plan(position_regions=region)

    def test_policy_changes_require_new_binding(self) -> None:
        base = _plan().channels["a"]
        with TemporaryDirectory() as root, Store(Path(root) / "state.db", "demo", "local") as store:
            store.bind("a", base.revision, base.fingerprint, _START)
            for options in ({"position_regions": [_FULL]}, {"track_memory_seconds": 2}, {"visit_memory_seconds": 2}):
                changed = _plan(**options).channels["a"]
                self.assertNotEqual(base.fingerprint, changed.fingerprint)
                with self.assertRaises(ValueError):
                    store.bind("a", changed.revision, changed.fingerprint, _START)


class ObservationRulesTests(unittest.TestCase):
    """缺框、缺位置与硬切不互相冒充，恢复会话不制造时长或过线。"""

    def test_unknown_position_counts_view_only(self) -> None:
        heat = HeatGrid(())
        rules = Rules("v", _DOOR, (_ZONE,), heat=heat)
        events = []
        for i, x in enumerate((.2, .3, .7, .8)):
            counts, added = rules.update(i / 5, [_track(x, position=False)])
            self.assertEqual(counts, {"v": 1})
            events.extend(added)
            heat.integrate(.2)
        self.assertEqual(events, [])
        self.assertFalse(heat.finish_second(reset=True).dwell)

    def test_weak_gap_keeps_visit_but_excludes_time(self) -> None:
        rules = Rules("v", _DOOR, (_ZONE,), grace=1.)
        for i, x in enumerate((.2, .3, .7, .8)):
            rules.update(i / 5, [_track(x)])
        counts, _ = rules.update(.8, [_track(.8, score=.2)])
        self.assertEqual(counts, {})
        self.assertEqual(rules.open_counts()["shelf"], 1)
        counts, events = rules.update(1.2, [_track(.8)])
        self.assertEqual(counts, {"v": 1, "shelf": 1})
        self.assertFalse(events)
        result = []
        for at, x in ((1.4, .3), (1.6, .2)):
            result.extend(rules.update(at, [_track(x)])[1])
        dwell, = [e for e in result if e.kind == "dwell"]
        self.assertAlmostEqual(dwell.seconds, .4)
        self.assertFalse(any(e.kind == "estimated" for e in result))

    def test_gap_cannot_infer_crossing(self) -> None:
        rules = Rules("v", _DOOR, (_ZONE,))
        for at in (0., .2):
            rules.update(at, [_track(.3)])
        rules.gap(.4)
        events = rules.update(.6, [_track(.7)])[1] + rules.update(.8, [_track(.8)])[1]
        self.assertFalse(any(e.kind in {"in", "out", "enter", "dwell"} for e in events))

    def test_timeout_and_hard_reset_do_not_resume(self) -> None:
        for hard in (False, True):
            rules = Rules("v", None, (_ZONE,), grace=.6)
            for i, x in enumerate((.2, .3, .7, .8)):
                rules.update(i / 5, [_track(x)])
            events = rules.reset() if hard else rules.gap(1.3)
            self.assertEqual([e.kind for e in events if e.key == "shelf"], ["right"])
            later = []
            for at, x in ((1.4, .8), (1.6, .8), (1.8, .3), (2., .2)):
                later.extend(rules.update(at, [_track(x)])[1])
            self.assertFalse(any(e.kind == "dwell" for e in later))

    def test_backtracking_is_ignored_without_state_loss(self) -> None:
        rules = Rules("v", None, (_ZONE,))
        rules.update(10., [_track()])
        self.assertEqual(rules.update(9., [_track(.2)]), ({}, []))
        self.assertEqual(rules.update(10., []), ({}, []))
        self.assertEqual(rules.update(10.2, [_track()])[0], {"v": 1, "shelf": 1})


class PolicyMeterTests(unittest.TestCase):
    """使用真实临时数据库，区分缺测、零人、待恢复和可发布的分项有效秒。"""

    def setUp(self) -> None:
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / "state.db"
        self.store = self.enterContext(Store(self.path, "demo", "local"))

    def test_position_unknown_is_missing_not_zero(self) -> None:
        c = _plan().channels["a"]
        meter = Meter(c, self.store, _START, _START + 2, None)
        for i in range(10):
            at = _START + i / 5
            meter.advance(at, contiguous=True)
            meter.quality["supplied_frames"] += 1
            meter.observe(at, [_track(position=False)])
        meter.cut()
        meter.advance(_START + 2)
        rows = {r["key"]: r for r in self.store.rows(_START, _START + 2)}
        self.assertGreater(float(str(rows["view-a"]["valid_seconds"])), 0)
        self.assertEqual(rows["view-a"]["average"], 1)
        self.assertEqual(rows["shelf"]["status"], "missing")
        self.assertIsNone(rows["shelf"]["average"])
        heat, = Store.heat_windows(self.path, "demo", "local", "a", c.revision, c.fingerprint,
                                  [(_START, _START + 300)], passages=False)
        self.assertEqual(heat, (0., {}))

    def test_invalid_second_retains_bounded_visit(self) -> None:
        c = _plan(position_regions=[_FULL], visit_memory_seconds=2).channels["a"]
        log = io.StringIO()
        meter = Meter(c, self.store, _START, _START + 4, log)
        for tick in range(20):
            at = _START + tick / 5
            meter.advance(at, contiguous=True)
            meter.quality["supplied_frames"] += 1
            if 5 <= tick < 10:
                meter.quality["failed"] += 1
                continue
            x = .3 if tick < 2 or tick >= 14 else .7
            meter.observe(at, [_track(x)])
        meter.cut()
        meter.advance(_START + 4)
        entries = [json.loads(line) for line in log.getvalue().splitlines()]
        missing = [row for row in entries if row["kind"] == "sample" and row["at"] == _START + 1]
        self.assertTrue(all(row["valid"] == 0 and "count" not in row for row in missing))
        dwell, = [row for row in entries if row["kind"] == "dwell"]
        self.assertAlmostEqual(dwell["seconds"], 1.2, places=5)
        self.assertFalse(any(row["kind"] == "estimated" for row in entries))

    def test_store_validity_overrides_keep_contract(self) -> None:
        c = _plan().channels["a"]
        self.store.bind("a", c.revision, c.fingerprint, _START)
        for overrides in ({"unknown": 0.}, {"shelf": 1.1}, {"shelf": nan}):
            with self.assertRaises(ValueError):
                self.store.write("a", c.version, _START, "first.1", c.kinds, valid=1., valid_by_key=overrides)
        self.store.write("a", c.version, _START, "first.1", c.kinds, valid=1.,
                         person_seconds={"view-a": 1.}, valid_by_key={"shelf": 0.}, heat_valid=0.)
        rows = {row["key"]: row for row in self.store.rows(_START, _START + 1)}
        self.assertEqual(rows["view-a"]["average"], 1.)
        self.assertIsNone(rows["shelf"]["person_seconds"])
        self.assertEqual(rows["shelf"]["coverage"], 0.)

    def test_invalid_time_is_quality_failure_not_exception(self) -> None:
        meter = Meter(_plan().channels["a"], self.store, _START, _START + 2, None)
        meter.observe(_START + .2, [_track()])
        meter.observe(_START + .1, [_track()])
        meter.observe(nan, [])
        self.assertEqual(meter.quality["clock"], 2)
        self.assertEqual(len(meter.observations), 1)

    def test_repeated_gap_notifications_are_bounded_between_observations(self) -> None:
        """低采样下的重连通知只保留首末，等时刻实测仍分隔后续独立缺口。"""
        meter = Meter(_plan(fps=1).channels["a"], self.store, _START, _START + 3, None)
        meter.observe(_START, [])
        for tick in range(1000):
            meter.gap(_START + .1 + tick / 2000)
        self.assertEqual(meter._gaps, [_START + .1, _START + .5995])
        meter.gap(_START + .7)
        meter.observe(_START + .7, [])
        for tick in range(1000):
            meter.gap(_START + .71 + tick / 10000)
        self.assertEqual(meter._gaps, [_START + .1, _START + .7, _START + .71, _START + .8099])
        self.assertEqual(meter.quality["invalid"], 0)
        meter.advance(_START + 1)
        for second in (1, 2):
            for tick in range(1000):
                meter.gap(_START + second + .1 + tick / 2000)
            self.assertLessEqual(len(meter._gaps), 2)
            self.assertEqual(meter.quality["invalid"], 0)
            meter.advance(_START + second + 1)
        self.assertTrue(all(not bucket.quality.get("invalid") for bucket in self.store.batch(8)))

    def test_distinct_gaps_do_not_integrate_across_buffered_observations(self) -> None:
        """多段真实观测间的缺口不能折叠成全秒首末而补算中间缺测时长。"""
        meter = Meter(_plan().channels["a"], self.store, _START, _START + 1, None)
        for pair in range(4):
            for offset in (0., .1):
                meter.quality["supplied_frames"] += 1
                meter.observe(_START + pair / 5 + offset, [_track()])
            if pair < 3:
                for tick in range(100):
                    meter.gap(_START + pair / 5 + .15 + tick / 10000)
        self.assertEqual(len(meter._gaps), 6)
        self.assertEqual(meter.quality["invalid"], 0)
        meter.cut()
        meter.advance(_START + 1)
        view, = [row for row in self.store.rows(_START, _START + 1) if row["key"] == "view-a"]
        self.assertAlmostEqual(float(str(view["valid_seconds"])), .4, places=5)
        self.assertAlmostEqual(float(str(view["person_seconds"])), .4, places=5)

    def test_last_gap_boundary_expires_visit_without_waiting_for_observation(self) -> None:
        """缺口首点暂停计量，合并后的末点仍须结算已经到期的区域会话。"""
        c = _plan(fps=3, position_regions=[_FULL], visit_memory_seconds=.6).channels["a"]
        log = io.StringIO()
        meter = Meter(c, self.store, _START, _START + 1, log)
        for tick, x in enumerate((.3, .7, .7)):
            meter.quality["supplied_frames"] += 1
            meter.observe(_START + tick / 10, [_track(x)])
        for tick in range(701):
            meter.gap(_START + .25 + tick / 1000)
        self.assertEqual(len(meter._gaps), 2)
        meter.advance(_START + 1, contiguous=True)
        entries = [json.loads(line) for line in log.getvalue().splitlines()]
        expired, = [row for row in entries if row["key"] == "shelf" and row.get("evidence")]
        self.assertEqual(expired["evidence"]["reason"], "expired")
        self.assertAlmostEqual(expired["evidence"]["triggeredAt"], _START + .95, places=5)
        self.assertEqual(meter.rules.open_counts()["shelf"], 0)

    def test_same_second_hard_cut_separates_reused_identity(self) -> None:
        c = _plan(position_regions=[_FULL], door={
            "key": _DOOR.key, "line": [list(p) for p in _DOOR.line],
            "outside": [list(p) for p in _LEFT], "inside": [list(p) for p in _RIGHT],
        }).channels["a"]
        log = io.StringIO()
        meter = Meter(c, self.store, _START, _START + 1, log)
        for tick, x in enumerate((.3, .3, .7, .7, .3)):
            if tick == 2:
                meter.cut()
            meter.quality["supplied_frames"] += 1
            meter.observe(_START + tick / 5, [_track(x)])
        meter.cut()
        meter.advance(_START + 1)
        events = [json.loads(line) for line in log.getvalue().splitlines()]
        self.assertFalse(any(row["kind"] in {"in", "out", "enter", "dwell"} for row in events))
        spans = [row["seconds"] for row in events if row["kind"] == "visible"]
        self.assertEqual(len(spans), 2)
        self.assertAlmostEqual(sum(spans), .6, places=5)

    def test_multi_second_gap_preserves_only_bounded_session(self) -> None:
        c = _plan(position_regions=[_FULL], visit_memory_seconds=3).channels["a"]
        log = io.StringIO()
        meter = Meter(c, self.store, _START, _START + 4, log)
        for tick in (*range(5), *range(15, 20)):
            at = _START + tick / 5
            meter.advance(at, contiguous=tick != 15)
            meter.quality["supplied_frames"] += 1
            meter.observe(at, [_track(.3 if tick < 2 or tick >= 17 else .7)])
        meter.cut()
        meter.advance(_START + 4)
        entries = [json.loads(line) for line in log.getvalue().splitlines()]
        dwell, = [row for row in entries if row["kind"] == "dwell"]
        self.assertAlmostEqual(dwell["seconds"], .8, places=5)
        for row in entries:
            if row["kind"] == "sample" and row["at"] in {_START + 1, _START + 2}:
                self.assertEqual(row["valid"], 0)
                self.assertNotIn("count", row)

    def test_weak_observation_is_unknown_not_empty(self) -> None:
        c = _plan(position_regions=[_FULL]).channels["a"]
        meter = Meter(c, self.store, _START, _START + 1, None)
        for tick in range(5):
            meter.quality["supplied_frames"] += 1
            meter.observe(_START + tick / 5, [_track(score=.2)])
        meter.cut()
        meter.advance(_START + 1)
        for row in self.store.rows(_START, _START + 1):
            self.assertEqual(row["status"], "missing")
            self.assertIsNone(row["average"])

    def test_successful_empty_frame_remains_valid_zero(self) -> None:
        c = _plan(position_regions=[_FULL]).channels["a"]
        meter = Meter(c, self.store, _START, _START + 1, None)
        for tick in range(5):
            meter.quality["supplied_frames"] += 1
            meter.observe(_START + tick / 5, [])
        meter.cut()
        meter.advance(_START + 1)
        for row in self.store.rows(_START, _START + 1):
            self.assertGreater(float(str(row["valid_seconds"])), 0)
            self.assertEqual(row["average"], 0)
