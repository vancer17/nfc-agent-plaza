"""真实 ByteTrack 的源时间生命周期及业务缺测边界，不访问摄像头或模型。"""

import unittest
from dataclasses import replace
from fractions import Fraction
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("需要客流分析运行时")

from camera_edge import MAX_AGE_NS, MAX_GAP_SECONDS
from tests.test_traffic_pipeline import _camera, _frame, _plan
from traffic import ByteTracker, Detector
from traffic.engine import Engine
from traffic.frames import Sample
from traffic.inference import Box
from traffic.store import Store
from traffic.types import Track

_BOX = (264., 50., 336., 250., .9)
_PIXELS = bytes(1280 * 720 * 3)


class ContinuityTests(unittest.TestCase):
    """同一段保号与统计连续性分别验收，真实失效必须撤销状态。"""

    def setUp(self) -> None:
        """所有业务写入只进入本用例的临时 SQLite。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.plan = _plan(_camera("a", position_regions=[]))
        self.store = self.enterContext(Store(self.root / "continuity.db", self.plan.shop, self.plan.gateway))

    def test_observation_and_position_qualifications(self) -> None:
        """强分数不自动证明脚点，弱实测不因可显示而获得人数或空间准入。"""
        strong = Track(7, _BOX[:4], .9, observed_at=.2)
        weak = replace(strong, score=.3, position_valid=True)
        self.assertEqual((strong.evidence, strong.previewable, strong.countable, strong.spatial_valid),
                         ("strong", True, True, False))
        self.assertEqual((weak.evidence, weak.previewable, weak.countable, weak.spatial_valid),
                         ("weak", True, False, False))
        self.assertTrue(replace(strong, position_valid=True).spatial_valid)
        for invalid in (-1., .05, 1.1, float("nan")):
            self.assertFalse(replace(strong, score=invalid).previewable)

    def test_verified_position_region_is_independent_of_score(self) -> None:
        """只有显式核准区域内的实测框底位置可以进入空间计量。"""
        region = ((.5, 0.), (1., 0.), (1., 1.), (.5, 1.))
        channel = replace(self.plan.channels["a"], position_regions=(region,))
        tracker = ByteTracker(channel)
        candidates = [(60., 40., 160., 250., .9), _BOX]
        self.assertEqual(tracker.update(0., candidates), [])
        tracks = sorted(tracker.update(.2, candidates), key=lambda item: item.box[0])
        self.assertEqual([track.spatial_valid for track in tracks], [False, True])
        self.assertEqual([track.observed_at for track in tracks], [.2, .2])

    def test_native_expiration_happens_before_reassociation(self) -> None:
        """真实库在匹配前按精确秒预算过期，不因换采样率或大步长复活旧ID。"""
        for fps in (3, 9):
            with self.subTest(fps=fps):
                tracker = ByteTracker(replace(self.plan.channels["a"], fps=fps, track_memory_seconds=.75))
                self.assertEqual(tracker.update(0., [_BOX]), [])
                first, = tracker.update(.1, [_BOX])
                continued, = tracker.update(.84, [_BOX])
                self.assertEqual(first.local_id, continued.local_id)
                self.assertEqual(tracker.update(1.60, [_BOX]), [])
                renewed, = tracker.update(1.70, [_BOX])
                self.assertNotEqual(first.local_id, renewed.local_id)

    def test_empty_measurements_do_not_emit_predictions(self) -> None:
        """成功的无人候选帧正常推进原生状态，但不能输出上次框或预测框。"""
        tracker = ByteTracker(self.plan.channels["a"])
        tracker.update(0., [_BOX])
        first, = tracker.update(.2, [_BOX])
        self.assertEqual(tracker.update(.4, []), [])
        self.assertEqual(tracker.update(.6, []), [])
        restored, = tracker.update(.8, [_BOX])
        self.assertEqual(first.local_id, restored.local_id)
        with self.assertRaises(ValueError):
            tracker.update(.8, [_BOX])
        with self.assertRaises(ValueError):
            tracker.update(.7, [_BOX])
        self.assertEqual(tracker.update(1., [_BOX])[0].local_id, first.local_id)

    def test_detector_failure_keeps_native_memory_without_fake_empty(self) -> None:
        """检测故障既不向跟踪器补空帧，也不把可靠同段轨迹重置。"""
        detector = Mock(spec=Detector)
        detector.detect.return_value = [_BOX]
        engine = Engine(self.plan, self.store, detector)
        stream = engine.streams["a"]
        for tick in (0, 1):
            engine.push(replace(_frame(tick), pixels=_PIXELS, native=True, boxes=None))
        tracker = stream.tracker
        assert tracker is not None
        original = stream.meter.observations[-1][1][0].local_id
        generation = stream.generation
        with patch.object(tracker, "update", wraps=tracker.update) as update:
            detector.detect.side_effect = OSError("离线模拟检测失败")
            with self.assertLogs("traffic.engine", level="ERROR"):
                engine.push(replace(_frame(2), pixels=_PIXELS, native=True, boxes=None))
            update.assert_not_called()
            detector.detect.side_effect = None
            engine.push(replace(_frame(3), pixels=_PIXELS, native=True, boxes=None))
        self.assertIs(stream.tracker, tracker)
        self.assertEqual(stream.generation, generation)
        self.assertEqual(stream.meter.observations[-1][1][0].local_id, original)
        self.assertEqual((stream.metrics["empty"], stream.metrics["soft_gaps"]), (0, 1))
        self.assertEqual(stream.meter.quality["failed"], 1)

    def test_source_gap_preserves_segment_but_expires_old_tracks(self) -> None:
        """短缺测可同号，超预算重现需新号；两者都没有伪造中间帧。"""
        engine = Engine(self.plan, self.store)
        stream = engine.streams["a"]
        engine.push(_frame(0, 300))
        engine.push(_frame(1, 300))
        first = stream.meter.observations[-1][1][0].local_id
        generation = stream.generation
        engine.push(_frame(5, 300))
        self.assertEqual(stream.meter.observations[-1][1][0].local_id, first)
        engine.push(_frame(15, 300))
        self.assertEqual(stream.meter.observations[-1][1], [])
        engine.push(_frame(16, 300))
        self.assertNotEqual(stream.meter.observations[-1][1][0].local_id, first)
        self.assertEqual(stream.generation, generation)
        self.assertEqual(stream.metrics["soft_gaps"], 2)

    def test_delivery_jitter_does_not_change_source_identity(self) -> None:
        """固定源帧带正负交付偏差，身份、业务源时间和候选证据仍逐帧一致。"""
        observed: list[tuple[Sample, float, str, list[Box], list[Track]]] = []

        def collect(sample: Sample, at: float, segment: str, boxes: list[Box], tracks: list[Track]) -> None:
            """只记录真实引擎交付的同一次候选与轨迹，不额外推理。"""
            observed.append((sample, at, segment, boxes, tracks))

        engine = Engine(self.plan, self.store, evidence=collect)
        offsets = (0., 0., .9, .7, .3, .8, .2, -.1, .6, .1)
        for tick, offset in enumerate(offsets):
            frame = _frame(tick, 300)
            engine.push(replace(frame, utc=frame.utc + offset, delivery_mono_ns=10_000 + tick))
        stream = engine.streams["a"]
        self.assertEqual(len(observed), len(offsets))
        self.assertEqual(len({row[2] for row in observed}), 1)
        self.assertEqual(len({track.local_id for row in observed for track in row[4]}), 1)
        self.assertEqual((stream.generation, stream.metrics["segment_resets"], stream.metrics["soft_gaps"]), (1, 0, 0))
        self.assertEqual([row[1] for row in observed], [self.plan.start + tick / 5 for tick in range(len(offsets))])
        self.assertEqual([row[0].delivery_mono_ns for row in observed], list(range(10_000, 10_000 + len(offsets))))
        self.assertTrue(all(row[3] == list(_frame(0, 300).boxes or ()) for row in observed))

    def test_new_sequence_with_repeated_pts_cuts_once(self) -> None:
        """重复交付的旧序号忽略；新序号却停住源时间时必须切段，不与交付抖动混同。"""
        engine = Engine(self.plan, self.store)
        stream = engine.streams["a"]
        engine.push(_frame(0, 300))
        engine.push(_frame(1, 300))
        tracker = stream.tracker
        engine.push(_frame(1, 300))
        self.assertIs(stream.tracker, tracker)
        self.assertEqual(stream.metrics["segment_resets"], 0)
        with self.assertLogs("traffic.engine", level="INFO") as logged:
            engine.push(replace(_frame(2, 300), pts=Fraction(1, 5)))
        self.assertEqual(stream.metrics["segment_resets"], 1)
        self.assertEqual(stream.metrics["reset_source_pts"], 1)
        self.assertEqual(len(logged.records), 1)
        self.assertNotEqual(stream.generation, 1)
        self.assertEqual(stream.meter.observations[-1][1], [])

    def test_forward_source_jump_cannot_advance_continuous_ledger(self) -> None:
        """无截止计划也不能因源 PTS 前跳而结算未来，当前交付只进入重锚后的新段。"""
        engine = Engine(replace(self.plan, end=None), self.store)
        stream = engine.streams["a"]
        for tick in range(10):
            engine.push(replace(_frame(tick, 300), delivery_mono_ns=10**9 + tick * 200_000_000))
        generation = stream.generation
        future = replace(_frame(10, 300), pts=Fraction(3600), delivery_mono_ns=3 * 10**9)
        with self.assertLogs("traffic.engine", level="INFO") as logged:
            engine.push(future)
        self.assertEqual(len(logged.records), 1)
        self.assertEqual(stream.metrics["reset_source_pts"], 1)
        self.assertEqual(stream.generation, generation + 1)
        self.assertEqual(stream.last_at, future.utc)
        self.assertEqual(stream.meter.second, self.plan.start + 2)
        self.assertEqual(stream.meter.observations[-1][1], [])
        progress = self.store.resume("a")
        assert progress is not None
        self.assertEqual(progress[0], self.plan.start + 1)
        engine.push(replace(_frame(11, 300), pts=Fraction(18_001, 5), delivery_mono_ns=3_200_000_000))
        self.assertEqual(stream.metrics["segment_resets"], 1)
        self.assertEqual(stream.last_at, self.plan.start + 2.2)

    def test_cumulative_acceleration_is_bounded_without_utc_ordering(self) -> None:
        """小步累计加速也受独立交付时钟约束，不能用每帧小于三秒绕过边界。"""
        engine = Engine(replace(self.plan, end=None), self.store)
        stream = engine.streams["a"]
        engine.push(replace(_frame(0, 300), delivery_mono_ns=10**9))
        # 所有单步均小于 P0 容限；第二步累计领先才越过同一权威边界。
        step = Fraction(MAX_GAP_SECONDS * 2, 3)
        engine.push(replace(_frame(1, 300), pts=step, delivery_mono_ns=1_200_000_000))
        self.assertEqual(stream.metrics["segment_resets"], 0)
        with self.assertLogs("traffic.engine", level="INFO"):
            engine.push(replace(_frame(2, 300), pts=step * 2, delivery_mono_ns=1_400_000_000))
        self.assertIsNone(stream.tracker)
        self.assertEqual(stream.metrics["reset_source_pts"], 1)
        self.assertEqual(stream.meter.second, self.plan.start + int(step))

    def test_bounded_delivery_jitter_and_source_gaps_keep_the_segment(self) -> None:
        """源缺口与单调时钟一起推进或偏差仍在三秒内时保段，UTC 回落不参与判断。"""
        engine = Engine(self.plan, self.store)
        stream = engine.streams["a"]
        for tick, utc, mono in ((0, 4., 1.), (1, 4.2, 1.2), (20, .4, 5.), (21, .6, 8.2)):
            engine.push(replace(_frame(tick, 300), utc=self.plan.start + utc,
                                delivery_mono_ns=int(mono * 10**9)))
        self.assertEqual(stream.metrics["segment_resets"], 0)
        self.assertEqual(stream.generation, 1)
        self.assertEqual(stream.last_at, self.plan.start + 8.2)
        self.assertEqual(stream.metrics["soft_gaps"], 1)

    def test_unbounded_delivery_lag_invalidates_the_business_mapping(self) -> None:
        """超容限的落后只证明映射失信，切段补缺后用当前交付重新锚定。"""
        engine = Engine(self.plan, self.store)
        stream = engine.streams["a"]
        for tick in (0, 1):
            engine.push(replace(_frame(tick, 300), delivery_mono_ns=10**9 + tick * 200_000_000))
        with self.assertLogs("traffic.engine", level="INFO") as logged:
            engine.push(replace(_frame(20, 300), utc=self.plan.start + 8., delivery_mono_ns=9 * 10**9))
        self.assertEqual(stream.metrics["reset_clock_mapping"], 1)
        self.assertEqual((len(logged.records), stream.generation, stream.meter.second), (1, 2, self.plan.start + 8))
        self.assertEqual(stream.last_at, self.plan.start + 8)
        rows = self.store.rows(self.plan.start, self.plan.start + 9)
        self.assertTrue(rows)
        self.assertTrue(all(row["status"] == "missing" and row["average"] is None for row in rows))

    def test_sustained_source_lag_does_not_freeze_or_zero_fill_the_ledger(self) -> None:
        """每秒交付但 PTS 仅前进 0.2 秒的百帧复现，账本补缺且每段只登记一次失信。"""
        engine = Engine(replace(self.plan, end=None), self.store)
        stream = engine.streams["a"]
        with self.assertLogs("traffic.engine", level="INFO") as logged:
            for tick in range(100):
                utc = self.plan.start + tick
                engine.push(replace(_frame(tick, 300), utc=utc, delivery_mono_ns=(tick + 1) * 10**9))
                engine.expire(utc)
        progress = self.store.resume("a")
        assert progress is not None
        self.assertLessEqual(self.plan.start + 99 - progress[0], MAX_GAP_SECONDS + 1)
        self.assertEqual(stream.metrics["reset_clock_mapping"], 24)
        self.assertEqual(stream.metrics["segment_resets"], stream.generation - 1)
        self.assertEqual(len(logged.records), stream.metrics["segment_resets"])
        self.assertTrue(all("reason=clock_mapping" in row.getMessage() for row in logged.records))
        engine.finish(self.plan.start + 100)
        rows = self.store.rows(self.plan.start, self.plan.start + 100)
        self.assertEqual(sum(int(str(row["planned_seconds"])) for row in rows), 100)
        self.assertEqual(sum(float(str(row["valid_seconds"])) for row in rows), 0)
        self.assertTrue(all(row["status"] == "missing" and row["average"] is None
                            and row["person_seconds"] is None for row in rows))
        quality = [value for row in rows if isinstance(value := row["quality"], dict)]
        self.assertTrue(any(value.get("clock", 0) for value in quality))

    def test_repeated_hard_failure_counts_one_existing_segment(self) -> None:
        """一个活跃段被撤权后，后续失败通知不重复登记同一个切段。"""
        engine = Engine(self.plan, self.store)
        stream = engine.streams["a"]
        engine.push(_frame(0, 300))
        engine.push(_frame(1, 300))
        with self.assertLogs("traffic.engine", level="INFO") as logged:
            stream.missing(self.plan.start + .3, "reset")
            stream.missing(self.plan.start + .4, "invalid")
            stream.missing(self.plan.start + .5, "clock")
        self.assertIsNone(stream.tracker)
        self.assertEqual(stream.metrics["segment_resets"], 1)
        self.assertEqual(stream.metrics["reset_authorization"], 1)
        self.assertEqual(len(logged.records), 1)

    def test_reanchor_never_sends_backwards_business_time(self) -> None:
        """源时钟回退重建锚点时，早于已接受映射时间的观测必须拒绝。"""
        engine = Engine(self.plan, self.store)
        stream = engine.streams["a"]
        engine.push(_frame(0, 300))
        engine.push(replace(_frame(1, 300), pts=Fraction(7, 10)))
        previous = stream.last_at
        with self.assertLogs("traffic.engine", level="INFO") as logged:
            engine.push(replace(_frame(2, 300), pts=Fraction(1, 10)))
        self.assertEqual(stream.last_at, previous)
        self.assertIsNone(stream.tracker)
        self.assertEqual(stream.meter.quality["clock"], 1)
        self.assertEqual(stream.metrics["segment_resets"], 1)
        self.assertEqual(stream.metrics["reset_source_pts"], 1)
        self.assertEqual(len(logged.records), 1)
        engine.push(replace(_frame(4, 300), pts=Fraction(1, 2)))
        at = [value for value, _ in stream.meter.observations]
        self.assertEqual(at, sorted(set(at)))
        self.assertGreater(stream.generation, 1)

    def test_epoch_revocation_and_restart_change_identity_namespace(self) -> None:
        """真实采集切代、授权失效和进程重启不能复用之前的轨迹身份空间。"""
        engine = Engine(self.plan, self.store)
        stream = engine.streams["a"]
        engine.push(_frame(0, 300))
        engine.push(_frame(1, 300))
        first_generation = stream.generation
        engine.push(_frame(2, 300, epoch="new"))
        self.assertGreater(stream.generation, first_generation)
        self.assertEqual(stream.meter.observations[-1][1], [])
        with self.assertRaises(PermissionError):
            engine.push(_frame(3, 300, epoch="new"), allowed=lambda: False)
        self.assertIsNone(stream.tracker)
        restarted = Engine(self.plan, self.store)
        self.assertNotEqual(stream.run_id, restarted.streams["a"].run_id)

    def test_deadline_after_native_update_discards_uncommitted_state(self) -> None:
        """原生更新后才超龄时不可继续使用不可回滚的状态，也不得发布该帧。"""
        detector = Mock(spec=Detector)
        detector.detect.return_value = [_BOX]
        engine = Engine(self.plan, self.store, detector)
        stream = engine.streams["a"]
        for tick in (0, 1):
            engine.push(replace(_frame(tick), pixels=_PIXELS, native=True, boxes=None))
        sample = replace(_frame(2), pixels=_PIXELS, native=True, boxes=None, received=10)
        with patch("traffic.engine.time.monotonic_ns", side_effect=[10, 10, 11 + MAX_AGE_NS]):
            engine.push(sample)
        self.assertIsNone(stream.tracker)
        self.assertEqual(stream.meter.quality["late"], 1)
        self.assertEqual(len(stream.meter.observations), 2)
        self.assertEqual(stream.metrics["reset_tracker_late"], 1)

    def test_hard_reset_is_not_ignored_when_wall_time_lags_source_mapping(self) -> None:
        """授权边界即使早于最后映射时间仍立即清除状态，统计时间不得倒退。"""
        engine = Engine(self.plan, self.store)
        stream = engine.streams["a"]
        engine.push(_frame(0, 300))
        engine.push(_frame(1, 300))
        previous = stream.last_at
        stream.missing(self.plan.start + .1, "reset")
        self.assertIsNone(stream.tracker)
        self.assertEqual(stream.last_at, previous)
        self.assertEqual(stream.meter.quality["reset"], 1)
