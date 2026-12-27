"""预览抗抖回归。使用归一化轨迹和真实 ByteTrack，测试不连接任何摄像头。"""

from dataclasses import replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest import TestCase

from scripts.monitor.vision.contracts import Door, Track
from scripts.monitor.vision.engine import Engine
from scripts.monitor.vision.replay import Continuity
from scripts.monitor.vision.stability import Preview
from scripts.monitor.vision.tests.test_engine import _DOOR, _INSIDE, _box, _rule, _track


class PreviewTests(TestCase):
    """覆盖实测、保持、冲突和失效，检查框及区域使用同一个计数集合。"""

    def stable(self, t: Track, door: Door | None = None) -> Preview:
        """以两帧相同实测初始化近静止目标。"""
        view = Preview(5, door, {"a": _INSIDE, "b": _INSIDE})
        for at in (0.0, 0.2):
            view.select(at, [t], gap=False)
        return view

    def test_weak_requires_anchor_and_never_renews(self) -> None:
        """单独的弱框不能计人。分数越低，对同轨位置的要求越高。"""
        t = _track(0.7)
        view = Preview(3, None, {"a": _INSIDE})
        weak = replace(t, score=0.18)
        boxes, zones = view.select(0, [weak], gap=False)
        self.assertFalse(boxes[0].counted)
        self.assertEqual(zones["a"], 0)
        view.select(0.3, [t], gap=False)
        for at in (0.6, 1.05):
            boxes, zones = view.select(at, [weak], gap=False)
            self.assertEqual(boxes[0].state, "weak")
            self.assertEqual(zones["a"], 1)
        boxes, zones = view.select(1.06, [weak], gap=False)
        self.assertFalse(boxes[0].counted)
        self.assertEqual(zones["a"], 0)
        view.select(1.3, [t], gap=False)
        offset = replace(_track(0.73), score=0.18)
        self.assertFalse(view.select(1.6, [offset], gap=False)[0][0].counted)

    def test_zone_membership_and_hold_deadline(self) -> None:
        """保持时沿用可信位置和区域，入口与室内按真实时间分别超时。"""
        t = _track(0.52)
        for door, limit in ((_DOOR, 0.4), (None, 0.7)):
            # 远离门线，两块重叠区分别统计。
            view = self.stable(_track(0.7), door)
            boxes, zones = view.select(0.2 + limit, [], gap=False)
            self.assertEqual(zones, {"a": 1, "b": 1})
            self.assertEqual(boxes[0].state, "held")
            self.assertEqual(boxes[0].track.score, 0.0)
            self.assertEqual(boxes[0].track.xyxy, _track(0.7).xyxy)
            self.assertEqual(
                view.select(0.21 + limit, [], gap=False), ([], {"a": 0, "b": 0})
            )
        view = self.stable(t)
        weak = replace(_track(0.49), score=0.4)
        boxes, zones = view.select(0.4, [weak], gap=False)
        self.assertEqual(boxes[0].state, "weak")
        self.assertEqual(zones, {"a": 1, "b": 1})
        self.assertEqual(view.select(0.6, [], gap=False)[0], [])  # 移动后不退回旧框。

    def test_no_phantom_or_double_count(self) -> None:
        """贴边、门线、移动、冲突和采样断点都不得冻结旧位置。"""
        for t in (_track(0.5), _track(0.05), _track(0.7, y=1.0)):
            self.assertEqual(self.stable(t, _DOOR).select(0.4, [], gap=False)[0], [])
        t = _track(0.7)
        self.assertEqual(self.stable(t).select(0.4, [], gap=True)[0], [])
        view = self.stable(t)
        view.select(0.4, [_track(0.79)], gap=False)
        self.assertEqual(view.select(0.6, [], gap=False)[0], [])
        for weak in ([], [replace(t, score=0.42)]):
            view = self.stable(t)
            boxes, zones = view.select(0.4, [*weak, _track(0.71, key=2)], gap=False)
            self.assertEqual([b.track.local_id for b in boxes if b.counted], [2])
            self.assertEqual(zones, {"a": 1, "b": 1})
            self.assertEqual(view.select(0.6, [], gap=False)[0], [])

    def test_small_box_and_jump(self) -> None:
        """小幅平移的高质量弱实测可以续显，突然远移后必须重新确认。"""
        t = Track(1, (0.6, 0.25, 0.66, 0.45), 0.8)
        view = self.stable(t)
        near = Track(1, (0.625, 0.25, 0.685, 0.45), 0.43)
        far = Track(1, (0.75, 0.25, 0.81, 0.45), 0.48)
        self.assertEqual(view.select(0.4, [near], gap=False)[0][0].state, "weak")
        self.assertFalse(view.select(0.6, [far], gap=False)[0][0].counted)
        self.assertFalse(view.select(0.8, [near], gap=False)[0][0].counted)

    def test_recovery_at_three_fps(self) -> None:
        """真实室内 3 FPS 漏掉一次，恢复时沿用编号，缺失不写入热力或事件。"""
        rule = _rule()
        rule.pop("door")
        rule["fps"] = 3
        with TemporaryDirectory() as folder:
            engine = Engine(rule, Path(folder) / "test.sqlite", "shop", offline=True)
            try:
                for i in range(5):
                    frame = engine.observe(i / 3, [_box(0.7)])
                key = frame["boxes"][0]["trackId"]
                missing = engine.observe(5 / 3, [])
                self.assertEqual(missing["boxes"][0]["state"], "held")
                self.assertEqual(missing["summary"]["current"], 1)
                self.assertEqual(missing["summary"]["zones"][0]["current"], 1)
                self.assertEqual(missing["events"], frame["events"])
                self.assertEqual(missing["heat"]["passages"], frame["heat"]["passages"])
                recovered = engine.observe(2, [_box(0.7)])
                self.assertEqual(recovered["boxes"][0]["trackId"], key)
                self.assertNotIn("state", recovered["boxes"][0])
                reduced = engine.observe(2.5, [], reduced=True)
                self.assertEqual(reduced["summary"]["current"], 0)
                self.assertEqual(reduced["boxes"], [])
            finally:
                engine.close()

    def test_replay_metrics(self) -> None:
        """只数同一轨迹短缺一帧，持续漏检和另一人同时入镜分开处理。"""
        metrics = Continuity()
        for ids in ((1, 2), (2, 3), (1, 3), (), (), (1,)):
            boxes = [
                {"counted": True, "trackId": i, "state": "weak" if i == 3 else "held"}
                for i in ids
            ]
            boxes.append({"counted": False, "trackId": 4})
            metrics.observe({"boxes": boxes, "summary": {"current": len(ids)}})
        self.assertEqual(
            metrics.totals, {"changes": 2, "singleFrameGaps": 1, "weak": 2, "held": 5}
        )
