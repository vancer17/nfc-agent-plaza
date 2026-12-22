"""单镜正式链路固定故障回归：源时间、强弱观测、遮挡、换人边界和过线。

仅使用合成坐标、实际 ByteTrack 与正式 Engine/SQLite，无模型矩阵或评测产品依赖。
"""

import io
import json
import unittest
from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory

from tests.test_traffic_pipeline import _GATE, _camera, _frame, _plan
from traffic import Box, ByteTracker
from traffic.engine import Engine
from traffic.rules import Rules
from traffic.store import Store
from traffic.validation import Row, score

_BODY: Box = (180., 50., 250., 260., .9)


class TrackingScenarios(unittest.TestCase):
    """固定输入验证业务需要的关联行为，不输出不同算法的比较分数。"""

    def test_strong_weak_gap_and_recovery(self) -> None:
        """已确认目标弱实测继续同号，空帧不补框，短缺口恢复仍保持身份。"""
        tracker = ByteTracker(_plan(_camera("a")).channels["a"])
        self.assertEqual(tracker.update(0., [_BODY]), [])
        strong, = tracker.update(.2, [_BODY])
        weak, = tracker.update(.4, [(*_BODY[:4], .3)])
        self.assertEqual(strong.local_id, weak.local_id)
        self.assertTrue(weak.previewable)
        self.assertFalse(weak.countable)
        self.assertEqual(tracker.update(.6, []), [])
        restored, = tracker.update(.8, [_BODY])
        self.assertEqual(strong.local_id, restored.local_id)
        self.assertTrue(restored.countable)

    def test_weak_candidate_does_not_create_person(self) -> None:
        """连续弱候选不能自行建立新身份，之后强观测仍需完整确认。"""
        tracker = ByteTracker(_plan(_camera("a")).channels["a"])
        for tick in range(5):
            self.assertEqual(tracker.update(tick / 5, [(*_BODY[:4], .3)]), [])
        self.assertEqual(tracker.update(1., [_BODY]), [])
        self.assertEqual(len(tracker.update(1.2, [_BODY])), 1)

    def test_memory_uses_source_seconds(self) -> None:
        """相同帧数但实际源时间超过预算时必须过期，宽窗口只关联已有弱实测。"""
        for memory, retained in ((1., False), (2., True)):
            with self.subTest(memory=memory):
                tracker = ByteTracker(_plan(_camera("a", track_memory_seconds=memory)).channels["a"])
                tracker.update(0., [_BODY])
                first, = tracker.update(.2, [_BODY])
                for at in (.4, .6, .8, 1., 1.2):
                    self.assertEqual(tracker.update(at, []), [])
                weak = tracker.update(1.405, [(*_BODY[:4], .3)])
                self.assertEqual(bool(weak), retained)
                if retained:
                    self.assertEqual(weak[0].local_id, first.local_id)
                tracker.update(1.6, [_BODY])
                latest, = tracker.update(1.8, [_BODY])
                self.assertEqual(latest.local_id == first.local_id, retained)

    def test_expired_identity_cannot_be_reused_for_same_position(self) -> None:
        """旧轨迹过期后，即使新人落在相同位置，也须建立新身份。"""
        tracker = ByteTracker(_plan(_camera("a")).channels["a"])
        tracker.update(0., [_BODY])
        old, = tracker.update(.2, [_BODY])
        self.assertEqual(tracker.update(2.2, [_BODY]), [])
        new, = tracker.update(2.4, [_BODY])
        self.assertNotEqual(old.local_id, new.local_id)

    def test_crossing_people_remain_two_tracks(self) -> None:
        """两个交错实测保持独立轨迹，输入框顺序变化不合并目标。"""
        tracker = ByteTracker(_plan(_camera("a")).channels["a"])
        identities: dict[int, int] = {}
        for tick in range(30):
            offset = (tick - 15) * -8
            boxes: list[Box] = [(220. + offset, 60., 285. + offset, 260., .87),
                               (220. - offset, 74., 285. - offset, 254., .84)]
            order = [0, 1] if offset < 0 else [1, 0]
            tracks = tracker.update(tick / 5, [boxes[person] for person in order])
            self.assertEqual(len(tracks), 0 if tick == 0 else 2)
            for track in tracks:
                self.assertIsNotNone(track.candidate_index)
                assert track.candidate_index is not None
                person = order[track.candidate_index]
                if tick == 1:
                    identities[person] = track.local_id
                else:
                    self.assertEqual(track.local_id, identities[person], f"第 {tick} 帧人物 {person} 被换号")

    def test_nested_candidates_and_two_people_require_independent_truth(self) -> None:
        """同样重叠候选可对应一人误检或两人，计分揭示多计，不能靠几何强行合并。"""
        channel = _plan(_camera("a", door=_GATE)).channels["a"]
        tracker = ByteTracker(channel)
        rules = Rules(channel.view, channel.door, ())
        observed: list[Row] = []
        identities: dict[int, int] = {}
        for tick in range(31):
            x = (.3 + .4 * tick / 30) * 544
            tracks = tracker.update(tick / 5, [(x - 30, 40., x + 30, 260., .95),
                                              (x - 25, 40., x + 25, 135., .9)])
            if tick == 1:
                identities = {t.candidate_index: t.local_id for t in tracks if t.candidate_index is not None}
            if tick > 1:
                self.assertEqual({t.candidate_index: t.local_id for t in tracks}, identities)
            _, events = rules.update(tick / 5, tracks)
            observed.extend({"key": e.key, "kind": e.kind, "at": e.at, "seconds": e.seconds} for e in events)
        samples: list[Row] = [{"key": "main", "kind": "sample", "at": at, "valid": 1} for at in range(7)]
        observed = samples + [e for e in observed if e["key"] == "main"]
        for people, extras in ((1, 1), (2, 0)):
            with self.subTest(manually_distinguished_people=people):
                truth: list[Row] = samples + [{"key": "main", "kind": "in", "at": 3., "seconds": 0.}] * people
                report, = score([{"key": "main", "kind": "door", "start": 0, "end": 7}], truth, observed)
                metric = report["in"]
                assert isinstance(metric, dict)
                self.assertEqual((metric["observed"], metric["extra"], metric["missed"]), (2, extras, 0))

    def test_rejected_source_time_does_not_advance_tracker(self) -> None:
        """重复、倒退和非有限源时间不能污染下一次有效观测。"""
        tracker = ByteTracker(_plan(_camera("a")).channels["a"])
        tracker.update(0., [_BODY])
        first, = tracker.update(.2, [_BODY])
        for at in (.2, 0., -1., float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                tracker.update(at, [_BODY])
        restored, = tracker.update(.4, [_BODY])
        self.assertEqual(restored.local_id, first.local_id)

    def test_standing_up_and_nested_boxes_do_not_duplicate_passages(self) -> None:
        """坐姿起身再往返一次，局部框干扰不应让正式账本重复确认过线。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        for nested in (False, True):
            with self.subTest(nested=nested):
                plan = _plan(_camera("a", door=_GATE))
                audit = io.StringIO()
                with Store(root / f"{nested}.sqlite", plan.shop, plan.gateway) as store:
                    engine = Engine(plan, store, audit=audit)
                    for tick in range(60):
                        center = 120. + min(max(tick - 10, 0), 59 - tick) * 12
                        top = max(60., 160. - max(tick - 5, 0) * 10)
                        boxes: list[Box] = [(center - 34, top, center + 34, 260., .91)]
                        if nested and (14 < tick < 22 or 36 < tick < 43):
                            boxes.append((center - 25, top, center + 25, 150., .74))
                        engine.push(replace(_frame(tick), boxes=tuple(boxes)))
                    engine.finish(plan.scheduled_end())
                    rows = store.rows(plan.start, plan.scheduled_end())
                self.assertEqual(sum(row["in"] or 0 for row in rows), 1)
                self.assertEqual(sum(row["out"] or 0 for row in rows), 1)
                events = [json.loads(line) for line in audit.getvalue().splitlines()]
                self.assertEqual([row["kind"] for row in events if row["key"] == "main" and row["kind"] != "sample"],
                                 ["in", "out"])


if __name__ == "__main__":
    unittest.main()
