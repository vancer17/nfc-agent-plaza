"""单次整帧推理、实测预览和业务统计的边界。使用真实 ByteTrack 和临时 SQLite，输入为合成帧。"""

import io
import time
import unittest
from dataclasses import replace
from fractions import Fraction
from functools import partial
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("需要客流分析运行时")

from camera_edge import MAX_AGE_NS
from tests.test_traffic_pipeline import _GATE, _RIGHT, _camera, _frame, _plan
from traffic import Box, ByteTracker, Detector
from traffic.analysis import LiveAnalysis
from traffic.engine import Engine
from traffic.service import _Slot
from traffic.store import Store

_FAR: Box = (119., 80., 153., 160., .26)  # 全图低分小目标。
_PIXELS = bytes(1280 * 720 * 3)  # 与测试计划一致的原画幅 BGR24，仅用于协议检查。


class SingleCameraTest(unittest.TestCase):
    """分离每台摄像头的记忆，实测观测驱动计量，预览只能消费同一份结果。"""

    def setUp(self) -> None:
        """为各个用例准备相同采样率的两台独立机位。"""
        self.plan = _plan(_camera("a"), _camera("b"))

    def test_independent_cameras_and_discontinuity(self) -> None:
        """跨路不能凑齐确认；换源重置，同段短缺口和降档保留原生记忆。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        store = self.enterContext(Store(root / "channels.db", self.plan.shop, self.plan.gateway))
        engine = Engine(self.plan, store)
        for tick, key, epoch, visible in (
            (0, "a", "first", False), (0, "b", "first", False),
            (1, "a", "first", True), (2, "a", "second", False),
            (2, "b", "first", True), (3, "a", "second", True),
            (7, "a", "second", True), (8, "a", "second", True),
        ):
            sample = _frame(tick, 300, key, epoch)
            engine.push(sample)
            engine.push(sample)
            observations = engine.streams[key].meter.observations
            self.assertEqual(sum(abs(at - sample.utc) < 1e-6 for at, _ in observations), 1)
            self.assertEqual(any(t.visible for t in observations[-1][1]), visible)
        engine.push(replace(_frame(9, 300, epoch="second"), degraded=True))
        engine.push(_frame(10, 300, epoch="second"))
        self.assertTrue(engine.streams["a"].meter.observations[-1][1])

    def test_weak_measurements_without_prediction_preview(self) -> None:
        """弱实测可显示但不计量；遮挡和空场不补框，长期空场后重新建轨。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        live = LiveAnalysis(self.plan, home=root)
        live.read("a", "first", False)
        store = self.enterContext(Store(root / "clipped.db", self.plan.shop, self.plan.gateway))
        detector = Mock(spec=Detector)
        engine = Engine(self.plan, store, detector, analysis=live)
        scores = [.5, .5, .1, 0., .9] + [0.] * 7 + [.85, .85]
        numbers = []
        for tick, score in enumerate(scores):
            detector.detect.return_value = [(0., 0., 270., 320., score)] if score else []
            engine.push(replace(_frame(tick), boxes=None, native=True, pixels=_PIXELS, received=time.monotonic_ns()))
            item = live.read("a", "first", False)
            assert item is not None
            tracks = engine.streams["a"].meter.observations[-1][1]
            self.assertEqual([b[4] for b in item.boxes], [t.local_id + 1 for t in tracks if t.previewable])
            self.assertEqual(bool(item.boxes), tick in (1, 2, 4, 13))
            if item.boxes:
                numbers.append(item.boxes[0][4])
            if tick == 2:
                self.assertEqual([(t.local_id, t.visible) for t in tracks], [(0, False)])
            if not score:
                self.assertFalse(tracks)
        self.assertEqual(numbers, [1, 1, 1, 2])
        self.assertEqual(detector.detect.call_count, len(scores))
        stats = engine.streams["a"].metrics
        self.assertEqual((stats["empty"], stats["weak"], stats["visible"]), (8, 1, 3))
        self.assertEqual((stats["unconfirmed_frames"], stats["weak_only_frames"], stats["visible_frames"]), (2, 1, 3))

    def test_mixed_confirmations_count_one_visible_frame(self) -> None:
        """同帧多人从强弱混合转为全弱，确认框数和输出帧数分别计算。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        store = self.enterContext(Store(root / "mixed.db", self.plan.shop, self.plan.gateway))
        detector = Mock(spec=Detector)
        engine = Engine(self.plan, store, detector)
        for tick, (left, right) in enumerate(((.8, .9), (.8, .9), (.4, .9), (.4, .3))):
            detector.detect.return_value = [(20., 40., 130., 260., left), (310., 30., 410., 240., right)]
            engine.push(replace(_frame(tick), boxes=None, native=True, pixels=_PIXELS))
        stats = engine.streams["a"].metrics
        self.assertEqual((stats["frames"], stats["confirmed"], stats["visible"]), (4, 6, 3))
        self.assertEqual((stats["empty"], stats["unconfirmed_frames"], stats["weak_only_frames"],
                          stats["visible_frames"]), (0, 1, 1, 2))

    def test_source_clock_and_reordered_frames(self) -> None:
        """旧交付不推进；新序号源停滞切段，旧代迟到不得撤销已接纳的新段。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        store = self.enterContext(Store(root / "clock.db", self.plan.shop, self.plan.gateway))
        detector = Mock(spec=Detector)
        detector.detect.return_value = [(140., 20., 230., 250., .9)]
        engine = Engine(self.plan, store, detector)
        stream = engine.streams["a"]
        first = replace(_frame(0), native=True, pixels=_PIXELS, boxes=None, pts=Fraction(90001, 90000),
                        delivery_mono_ns=10**9)
        second = replace(first, seq=2, utc=first.utc + .2, pts=first.pts + Fraction(1, 5),
                         delivery_mono_ns=1_200_000_000)
        engine.push(first)
        engine.push(second)
        engine.push(first)
        engine.push(second)
        self.assertEqual(detector.detect.call_count, 2)
        self.assertEqual(stream.meter.cursor, "first.2")
        self.assertIs(type(stream.tracker), ByteTracker)
        # 较新的交付与序号却携带相同 PTS，属于源停滞，不能作为旧帧重传忽略。
        engine.push(replace(second, seq=3, utc=first.utc + .4, delivery_mono_ns=1_400_000_000))
        self.assertEqual(detector.detect.call_count, 3)
        self.assertEqual(stream.metrics["reset_source_pts"], 1)
        self.assertEqual(stream.meter.observations[-1][1], [])
        engine.push(replace(first, seq=5, utc=first.utc + .8, pts=first.pts + Fraction(4, 5),
                            delivery_mono_ns=1_800_000_000))
        self.assertEqual(len(stream.meter.observations[-1][1]), 1)
        engine.push(replace(first, seq=9, utc=first.utc + 1.6, pts=first.pts + Fraction(8, 5),
                            delivery_mono_ns=2_600_000_000))
        self.assertEqual(len(stream.meter.observations[-1][1]), 1)
        engine.push(replace(first, epoch="next", utc=first.utc + 2., delivery_mono_ns=3_000_000_000))
        new_tracker = stream.tracker
        engine.push(replace(second, seq=20))
        self.assertEqual(stream.meter.cursor, "next.1")
        self.assertIs(stream.tracker, new_tracker)
        self.assertEqual((detector.detect.call_count, stream.metrics["segment_resets"]), (6, 2))
        engine.push(replace(second, epoch="next", utc=first.utc + 2.2, delivery_mono_ns=3_200_000_000))
        self.assertEqual(len(stream.meter.observations[-1][1]), 1)
        self.assertEqual(stream.metrics["segment_resets"], 2)

    def test_inflight_epoch_change(self) -> None:
        """送检时的采集代次已失效，旧回调不占用新机位的游标或空场时长。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        store = self.enterContext(Store(root / "switch.db", self.plan.shop, self.plan.gateway))
        slot = _Slot(self.plan.channels["a"], "")
        sample = replace(_frame(0), native=True, pixels=_PIXELS, boxes=None)
        slot.offer(0, sample)
        slot.take()

        def change_epoch(pixels: bytes, *, size: tuple[int, int]) -> list[Box]:
            """在尚未返回检测结果时投递新代次的首张原图。

            :param pixels: 当前送检的遮挡图。
            :param size: 本路原画幅。
            :returns: 上一代次的空观测。
            """
            slot.offer(0, replace(sample, epoch="next", utc=sample.utc + .2))
            return []

        detector = Mock(spec=Detector)
        detector.detect.side_effect = change_epoch
        engine = Engine(self.plan, store, detector)
        with self.assertRaises(PermissionError):
            engine.push(sample, allowed=partial(slot.current, 0, sample.epoch))
        stream = engine.streams["a"]
        self.assertEqual((stream.meter.cursor, stream.meter.observations), ("", []))
        self.assertEqual(store.pending(), 0)
        new_frame, skipped, failure = slot.take()
        assert new_frame is not None
        self.assertEqual((new_frame.epoch, skipped, failure), ("next", 0, None))

    def test_failed_detection_and_empty_result(self) -> None:
        """插件首次失败后成功空帧照常推进。缺测秒不作为空场，重放不重复提交。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a"), duration=2)
        store = self.enterContext(Store(root / "failure.db", plan.shop, plan.gateway))
        detector = Mock(spec=Detector)
        detector.detect.side_effect = [OSError("检测中断")] + [[] for _ in range(9)]
        engine = Engine(plan, store, detector)
        stream = engine.streams["a"]
        with self.assertLogs("traffic.engine", level="ERROR"):
            for tick in range(10):
                sample = replace(_frame(tick), native=True, pixels=_PIXELS, boxes=None)
                engine.push(sample)
                engine.push(sample)
                if not tick:
                    self.assertEqual(stream.meter.quality["failed"], 1)
                    self.assertIsNone(stream.tracker)
        self.assertEqual(detector.detect.call_count, 10)
        self.assertEqual((stream.metrics["submitted"], stream.metrics["frames"], stream.metrics["empty"]), (10, 9, 9))
        engine.finish(plan.scheduled_end())
        row, = store.rows(plan.start, plan.scheduled_end())
        self.assertAlmostEqual(float(str(row["valid_seconds"])), .8, places=5)
        self.assertEqual((row["average"], store.pending()), (0, 1))
        self.assertEqual(store.resume("a"), (plan.scheduled_end() - 1, "first.10"))

    def test_stale_result_and_wrong_input(self) -> None:
        """推理期间过期、降档和原图夹带预计算框均不可产生空场或推进跟踪。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        store = self.enterContext(Store(root / "reject.db", self.plan.shop, self.plan.gateway))
        detector = Mock(spec=Detector)
        detector.detect.return_value = []
        engine = Engine(self.plan, store, detector)
        sample = replace(_frame(0), native=True, pixels=_PIXELS, boxes=None, received=10)
        with patch("traffic.engine.time.monotonic_ns", side_effect=[10, 11 + MAX_AGE_NS]):
            engine.push(sample)
        engine.push(replace(_frame(1), native=True, pixels=_PIXELS, boxes=None), overloaded=True)
        with self.assertLogs("traffic.engine", level="ERROR"):
            engine.push(replace(_frame(2), native=True, pixels=_PIXELS))
        stream = engine.streams["a"]
        self.assertIsNone(stream.tracker)
        self.assertEqual([stream.meter.quality[key] for key in ("late", "overloaded", "failed")], [1, 1, 1])
        self.assertEqual((detector.detect.call_count, stream.meter.observations), (1, []))
        self.assertEqual((stream.metrics["frames"], stream.metrics["empty"]), (0, 0))

    def test_preview_preserves_crossing_and_dwell(self) -> None:
        """主目标跨桶进出并完成停留。订阅开关不影响全图推理次数、逐秒审计和聚合。"""
        plan = _plan(_camera("a", door=_GATE, zones=[{"key": "seat", "polygon": _RIGHT}]))
        end = plan.scheduled_end()
        root = Path(self.enterContext(TemporaryDirectory()))
        logs = []
        for active in (False, True):
            audit = io.StringIO()
            live = LiveAnalysis(plan, home=root)
            if active:
                live.read("a", "first", False)
            detector = Mock(spec=Detector)
            with Store(root / f"{active}.db", plan.shop, plan.gateway) as store:
                engine = Engine(plan, store, detector, analysis=live, audit=audit)
                for tick in range(60):
                    # 主目标始终与左侧小框分离。远处低分候选不能独自建轨。
                    sample = _frame(tick, 191 + 6 * min(tick, 59 - tick))
                    assert sample.boxes is not None
                    detector.detect.return_value = [*sample.boxes, _FAR]
                    engine.push(replace(sample, pixels=_PIXELS, native=True, boxes=None,
                                        received=time.monotonic_ns()))
                    if active:
                        item = live.read("a", "first", False)
                        assert item is not None
                        expected = [1] if tick else []
                        self.assertEqual([box[4] for box in sorted(item.boxes, reverse=True)], expected)
                stats = engine.streams["a"].metrics
                self.assertEqual(detector.detect.call_count, 60)
                self.assertEqual(stats["visible"], 59)
                engine.finish(end)
                rows = store.rows(plan.start, end)
                first, seat, _, last, completed, tail = rows
                self.assertEqual((first["in"], first["out"], last["in"], last["out"]), (1, 0, 0, 1))
                self.assertEqual((seat["enter"], completed["enter"], completed["dwell_count"]), (1, 0, 1))
                self.assertAlmostEqual(float(str(completed["dwell_seconds"])), 6.4, places=5)
                self.assertAlmostEqual(float(str(tail["visible_seconds"])), 11.6, places=5)
                self.assertTrue(audit.getvalue())
                logs.append((audit.getvalue(), rows))
        self.assertEqual(logs[0], logs[1])
