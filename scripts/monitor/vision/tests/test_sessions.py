"""单镜匿名关联回归。输入合成轨迹与真实 ByteTrack 像素候选，无需视频或数据库。"""

from dataclasses import replace
from unittest import TestCase

from scripts.monitor.vision.contracts import Track
from scripts.monitor.vision.sessions import Sessions
from scripts.monitor.vision.tracking import Tracker


def _track(raw: int, x: float = 0.5, width: float = 0.1) -> Track:
    """创建指定宽度和中心的观察框。"""
    return Track(raw, (x - width / 2, 0.2, x + width / 2, 0.6), 0.9)


class SessionTests(TestCase):
    """检查一对一、真实采样间隔和缺测期间的生命周期。"""

    def test_gap_and_weak_do_not_reuse_or_renew(self) -> None:
        """弱框不能建会话或刷新时限，采样断档后旧编号也不得复用。"""
        pool = Sessions(5)
        t = _track(42)
        weak = replace(t, score=0.35)
        self.assertEqual(pool.update(0.0, [weak], gap=False), [])
        first = pool.update(0.2, [t], gap=False)[0]
        self.assertEqual(first.xyxy, t.xyxy)
        for i in range(2, 9):
            self.assertEqual(
                pool.update(i / 5, [weak], gap=False), [replace(first, score=0.35)]
            )
        self.assertEqual(pool.update(1.8, [weak], gap=False), [])
        second = pool.update(2, [t], gap=False)[0]
        third = pool.update(2.2, [t], gap=True)[0]
        self.assertLess(first.local_id, second.local_id)
        self.assertLess(second.local_id, third.local_id)

    def test_motion_and_scale(self) -> None:
        """不同画幅占比和帧率使用相同运动约束，空一帧后可靠恢复。"""
        for fps in (3, 5, 10):
            for width in (0.04, 0.16):
                pool = Sessions(fps)
                first = pool.update(0, [_track(4, 0.2, width)], gap=False)[0]
                pool.update(1 / fps, [_track(4, 0.2 + 0.35 * width, width)], gap=False)
                self.assertEqual(pool.update(2 / fps, [], gap=False), [])
                t = _track(101, 0.2 + 1.05 * width, width)
                resumed = pool.update(3 / fps, [t], gap=False)
                self.assertEqual(resumed, [replace(t, local_id=first.local_id)])
                wrong = _track(105, t.foot[0], width * 2)
                changed = pool.update(4 / fps, [wrong], gap=False)[0]
                self.assertNotEqual(changed.local_id, first.local_id)

    def test_expiry_and_one_to_one(self) -> None:
        """即使换号且输入顺序反转，仍可匹配两个分离目标；静止时限也有上限。"""
        pool = Sessions(5)
        a, b = _track(1, 0.2), _track(2, 0.6)
        first = pool.update(0, [a, b], gap=False)
        pool.update(0.2, [a, b], gap=False)
        resumed = pool.update(1.9, [_track(3, 0.6), _track(4, 0.2)], gap=False)
        self.assertEqual(resumed, first[::-1])
        after = pool.update(4.1, [a, b], gap=False)
        self.assertTrue(
            {t.local_id for t in first}.isdisjoint(t.local_id for t in after)
        )

    def test_reappearance_after_weak_observations(self) -> None:
        """同一原始编号长时间只有弱观测，突然出现在远处也不能重新绑定。"""
        pool = Sessions(5)
        first = pool.update(0.0, [_track(41, 0.2)], gap=False)[0]
        for i in range(1, 6):
            pool.update(i / 5, [replace(_track(41, 0.2), score=0.3)], gap=False)
        after = pool.update(1.2, [_track(41, 0.8)], gap=False)[0]
        self.assertNotEqual(after.local_id, first.local_id)

    def test_reassigned_strong_beats_weak(self) -> None:
        """新强轨迹接替同位置弱框时，只发布一次，会话号沿用原有值。"""
        pool = Sessions(3)
        first = pool.update(0.0, [_track(41)], gap=False)
        both = [replace(_track(41), score=0.3), _track(42)]
        self.assertEqual(pool.update(1 / 3, both, gap=False), first)
        with self.assertRaises(ValueError):
            pool.update(2 / 3, [_track(42), _track(42)], gap=False)

    def test_ambiguous_rows_and_columns(self) -> None:
        """前后任一侧存在不可区分的候选时，不用列表顺序选择。"""
        a, b = _track(5, 0.47), _track(6, 0.53)
        t = _track(9)
        for before, after in (([a, b], [t]), ([t], [a, b])):
            pool = Sessions(5)
            keys = {item.local_id for item in pool.update(0, before, gap=False)}
            new = pool.update(0.2, after, gap=False)
            self.assertEqual(len({item.local_id for item in new}), len(after))
            self.assertTrue(keys.isdisjoint(item.local_id for item in new))

    def test_hint_cannot_break_geometry(self) -> None:
        """预留接口不能指定候选以外的会话。"""

        class Invalid:
            def choose(self, at, track, candidates):
                return 999

        pool = Sessions(5, hint=Invalid())
        pool.update(0, [_track(1, 0.47), _track(2, 0.53)], gap=False)
        after = pool.update(0.2, [_track(3)], gap=False)
        self.assertEqual(after[0].local_id, 3)

    def test_nested_replacement_with_tracker(self) -> None:
        """同时出现全身和上身，之后只见上身。每次至多一个框且编号不变。"""
        full = (170, 64, 250, 256, 0.86)
        upper = (170, 64, 250, 144, 0.8)
        detections = [[full]] * 5 + [[full, upper]] * 4 + [[upper]] * 4
        tracker = Tracker(3, lost_track_buffer=27)
        pool = Sessions(3)
        keys = set()
        overlap = False
        for i, boxes in enumerate(detections):
            tracks = tracker.update(i / 3, boxes)
            overlap |= len(tracks) == 2
            current = pool.update(i / 3, tracks, gap=False)
            if i:
                self.assertEqual(len(current), 1)
                keys.add(current[0].local_id)
        self.assertTrue(overlap)
        self.assertEqual(len(keys), 1)
        self.assertLess(current[0].xyxy[3], 0.5)

    def test_two_existing_tracks_may_overlap(self) -> None:
        """两个原先就存在的目标相遇不可被合并，即使外框形如嵌套。"""
        pool = Sessions(5)
        tall = _track(51)
        short = Track(81, (0.35, 0.2, 0.45, 0.35), 0.75)
        first = pool.update(0, [short, tall], gap=False)
        for i in range(1, 4):
            x = min(0.45, 0.35 + 0.05 * i)
            t = replace(short, xyxy=(x, 0.2, x + 0.1, 0.35))
            current = pool.update(i / 5, [t, tall], gap=False)
            self.assertEqual(
                [item.local_id for item in current], [item.local_id for item in first]
            )

    def test_cold_start_requires_exact_top_and_edges(self) -> None:
        """同帧新轨迹必须高度吻合才去重，有横向错位或不同顶部时留作两人。"""
        tall = _track(13)
        upper = Track(14, (0.45, 0.2, 0.55, 0.37), 0.88)
        for tracks in ([tall, upper], [upper, tall]):
            pool = Sessions(3)
            current = pool.update(0.0, tracks, gap=False)
            self.assertEqual(current, [replace(tall, local_id=1)])
            self.assertEqual(pool.update(1 / 3, tracks, gap=False), current)
            self.assertEqual(pool.update(2 / 3, [upper], gap=False)[0].local_id, 1)
        for box in ((0.46, 0.2, 0.56, 0.37), (0.45, 0.214, 0.55, 0.384)):
            pair = [tall, replace(upper, xyxy=box)]
            self.assertEqual(len(Sessions(3).update(0, pair, gap=False)), 2)

    def test_extreme_jump_retires_even_same_raw_id(self) -> None:
        """相邻两帧发生多倍框宽的跳转，须撤销旧保持和旧访问。"""
        pool = Sessions(5)
        for i in (0, 1, 2):
            prev = pool.update(i / 5, [_track(21, 0.2)], gap=False)[0]
        after = pool.update(0.6, [_track(21, 0.8)], gap=False)[0]
        self.assertNotEqual(after.local_id, prev.local_id)
        self.assertEqual(pool.retired, {prev.local_id})
        pool.update(0.8, [_track(21, 0.8)], gap=False)
        self.assertEqual(pool.retired, set())

    def test_two_second_boundary_uses_source_clock_tolerance(self) -> None:
        """3 FPS 时恰好两秒的静止恢复不受浮点舍入影响，超过容差则新建。"""
        for offset in (0.0, 0.001):
            pool = Sessions(3)
            pool.update(6.5, [_track(12)], gap=False)
            first = pool.update(6.5 + 1 / 3, [_track(12)], gap=False)[0]
            next_t = 8.5 + 1 / 3 + offset
            after = pool.update(next_t, [_track(13)], gap=False)[0]
            self.assertEqual(first.local_id == after.local_id, offset == 0)
