"""纯内存门店轨迹回归，覆盖标定、有限门线、在场与停留的真实时间语义。"""

import unittest
from dataclasses import replace
from math import nan

from traffic.geometry import contains, validate_door, validate_polygon
from traffic.rules import Rules
from traffic.types import Door, Event, Polygon, Track, Zone


def _box(left: float, right: float) -> Polygon:
    """构造分析画幅中从左到右的一段全高标定区域。"""
    return ((left, 0), (left, 1), (right, 1), (right, 0))


_DOOR = Door("main", ((0.5, 0.25), (0.5, 0.75)), _box(0, 0.42), _box(0.58, 1))
_ZONE = Zone("shelf", _box(0.5, 1))


def _track(x: float, y: float = 0.5, identity: int = 1, score: float = 0.9) -> Track:
    """从归一化足点生成实际画幅的人体框，中心点与足点分处不同行。"""
    return Track(identity, (x * 544 - 8, y * 320 - 60, x * 544 + 8, y * 320), score)


def _walk(rules: Rules, xs: list[float], y: float = 0.5, start: float = 0.) -> list[Event]:
    """按 5 fps 连续送入同一条轨迹，收集按确认顺序输出的匿名事件。"""
    result: list[Event] = []
    for i, x in enumerate(xs):
        _, events = rules.update(start + i / 5, [_track(x, y)])
        result.extend(events)
    return result


class CalibrationTests(unittest.TestCase):
    """拒绝含糊的几何输入，允许有凹角的真实标定。"""

    def test_concave_polygon_and_boundary(self) -> None:
        """凹角不算内部，顶点和边按遮蔽区要求包含在内。"""
        polygon = ((0, 0), (0, 1), (0.5, 0.5), (1, 1), (1, 0))
        validate_polygon(polygon)
        self.assertFalse(contains(polygon, (0.5, 0.75)))
        for point in ((0.5, 0.4), (0.5, 0.5), (0.2, 0.8), (1., 1.)):
            self.assertTrue(contains(polygon, point))

    def test_invalid_polygons(self) -> None:
        """越界、非有限、自交、零面积、重复点、相邻边折返和非邻接边接触全部拒绝。"""
        for polygon in (_box(-0.01, 1), _box(0.1, nan), ((0, 0), (1, 1), (1, 0), (0, 1)),
                        ((0, 0), (0.1, 0.1), (0.4, 0.4)), _box(0, 1) + ((0, 0),),
                        ((0, 0), (1, 0), (0.5, 0), (1, 1), (0, 1)),
                        ((0, 0), (1, 0), (1, 1), (0.5, 0), (0, 1))):
            with self.subTest(polygon=polygon), self.assertRaises(ValueError):
                validate_polygon(polygon)

    def test_bad_door_and_duplicate_keys(self) -> None:
        """无效门线、同侧或横跨确认区和同名区域不能装配成规则。"""
        for door in (replace(_DOOR, line=((0, 0), (0, 0))), replace(_DOOR, outside=_box(0.6, 1)),
                     replace(_DOOR, outside=_box(0, 0.55))):
            with self.subTest(door=door), self.assertRaises(ValueError):
                validate_door(door)
        with self.assertRaises(ValueError):
            Rules("view", _DOOR, (_ZONE, _ZONE))


class DoorTests(unittest.TestCase):
    """按真实交点和双侧稳定确认计门线事件，门线方向由业务区域决定。"""

    def test_reentry_and_late_confirmation(self) -> None:
        """跨桶确认回填交点时刻，门线交换端点不影响进、出、再进的方向。"""
        for line in (_DOOR.line, (_DOOR.line[1], _DOOR.line[0])):
            rules = Rules("view", replace(_DOOR, line=line), ())
            events = _walk(rules, [0.2, 0.4, 0.6, 0.7, 0.4, 0.3, 0.6, 0.7], start=299.6)
            self.assertEqual([e.kind for e in events], ["in", "out", "in"])
            self.assertAlmostEqual(events[0].at, 299.9)

    def test_parallel_targets_and_exact_touch(self) -> None:
        """两人脚点恰在线上停留一帧后通过，按人分别计数。"""
        rules = Rules("view", _DOOR, ())
        result: list[Event] = []
        for i, x in enumerate([0.3, 0.4, 0.5, 0.6, 0.7]):
            counts, events = rules.update(i / 5, [_track(x, 0.3), _track(x, 0.6, identity=2)])
            self.assertEqual(counts, {"view": 2})
            result.extend(events)
        self.assertEqual(result, [Event("main", "in", 0.4)] * 2)

    def test_pause_on_line(self) -> None:
        """同一交点连续可见后继续前进只算一次，触线后原路退回不算通过。"""
        rules = Rules("v", _DOOR, ())
        self.assertEqual(_walk(rules, [0.3, 0.4, 0.5, 0.5, 0.6, 0.7]), [Event("main", "in", 0.4)])
        self.assertEqual(_walk(rules, [0.5, 0.5, 0.6, 0.7], start=1.2), [])

    def test_turnaround_endpoints_and_extensions(self) -> None:
        """线边折返、贴线徘徊和经过延长线或端点都不产生进出。"""
        for y in (0.2, 0.25, 0.75, 0.85):
            self.assertEqual(_walk(Rules("v", _DOOR, ()), [0.2, 0.3, 0.7, 0.8], y), [])
        self.assertEqual(_walk(Rules("v", _DOOR, ()), [0.2, 0.4, 0.5, 0.4, 0.6, 0.3, 0.3]), [])

    def test_unconfirmed_and_lost(self) -> None:
        """少于最短确认时间只产生不确定事件，断流和失踪后不得按旧位置补过门。"""
        rules = Rules("v", _DOOR, (), confirm=0.2)
        for at, x in ((0., 0.3), (0.2, 0.4), (0.3, 0.6), (0.4, 0.7)):
            self.assertEqual(rules.update(at, [_track(x)])[1], [])
        self.assertEqual([e.kind for e in rules.reset() if e.key == "main"], ["uncertain"])
        _walk(rules, [0.2, 0.3])
        rules.update(0.3, [])
        self.assertEqual(_walk(rules, [0.6, 0.7], start=0.4), [])

    def test_confirmation_at_unix_timestamp(self) -> None:
        """UTC 秒浮点舍入不能吞掉恰好 100 毫秒的有效确认。"""
        rules = Rules("v", _DOOR, ())
        start = 1_780_000_000.0
        for i, x in enumerate((0.3, 0.4, 0.6, 0.7)):
            _, events = rules.update(start + i / 10, [_track(x)])
        self.assertEqual([e.kind for e in events], ["in"])


class PresenceTests(unittest.TestCase):
    """分开核对默认视野的连续可见、区域完整停留、遮挡估计及截断。"""

    def test_default_view_reset(self) -> None:
        """10 秒可见、断流 5 秒、恢复 8 秒，重新使用相同编号仍为两段。"""
        rules = Rules("view", None, ())
        self.assertEqual(_walk(rules, [0.6] * 51), [])
        first = rules.reset()
        self.assertEqual(_walk(rules, [0.6] * 41, start=15), [])
        second = rules.reset()
        self.assertEqual([e.seconds for e in first + second if e.kind == "visible"], [10., 8.])
        self.assertEqual(rules.reset(), [])
        self.assertEqual(rules.open_counts(), {"view": 0})

    def test_start_inside_and_truncate(self) -> None:
        """启动已在场不记进入，完整观察到离开记左截断，仍在场记双侧截断。"""
        rules = Rules("v", None, (_ZONE,))
        self.assertEqual(_walk(rules, [0.6, 0.7, 0.6]), [])
        self.assertEqual(rules.open_counts(), {"v": 1, "shelf": 1})
        self.assertEqual(_walk(rules, [0.4, 0.3], start=1.0), [Event("shelf", "left", 1.)])
        _walk(rules, [0.6, 0.7], start=1.4)
        self.assertEqual([e.kind for e in rules.reset() if e.key == "shelf"], ["right"])
        _walk(rules, [0.6, 0.7])
        self.assertEqual([e.kind for e in rules.reset() if e.key == "shelf"], ["both"])

    def test_multiple_regions_jitter_and_reentry(self) -> None:
        """在重叠区域独立计人数，边界抖动不重复进区，跨桶离开后可再次进入。"""
        rules = Rules("v", None, (_ZONE, Zone("desk", _box(0.7, 1))))
        events = _walk(rules, [0.3, 0.4, 0.6, 0.7, 0.499, 0.501, 0.4, 0.3, 0.6, 0.7], start=299.)
        self.assertEqual([e.kind for e in events], ["enter", "dwell", "enter"])
        self.assertAlmostEqual(events[0].at, 299.4)
        self.assertAlmostEqual(events[1].at, 300.2)
        self.assertAlmostEqual(events[1].seconds, 0.8)
        counts, _ = rules.update(301., [_track(0.8), _track(0.6, identity=2)])
        self.assertEqual(counts, {"v": 2, "shelf": 2, "desk": 1})

    def test_short_occlusion(self) -> None:
        """短遮挡期间人数为零，视野时长断开，区内估计时间独立记录。"""
        rules = Rules("v", None, (_ZONE,))
        _walk(rules, [0.3, 0.4, 0.6, 0.7])
        counts, events = rules.update(0.8, [])
        self.assertEqual(counts, {"v": 0, "shelf": 0})
        self.assertEqual(events, [Event("v", "visible", 0.6, 0.6)])
        result = _walk(rules, [0.8, 0.4, 0.3], start=1)
        self.assertEqual([e.kind for e in result], ["estimated", "dwell"])
        self.assertAlmostEqual(result[0].seconds, 0.4)
        self.assertAlmostEqual(result[1].seconds, 0.8)

    def test_occlusion_across_boundary_or_timeout(self) -> None:
        """缺席期间越界或超过容忍窗后恢复均需截断，禁止补算完整停留。"""
        for at, x in ((1.0, 0.3), (1.2, 0.6)):
            rules = Rules("v", None, (_ZONE,))
            _walk(rules, [0.3, 0.4, 0.6, 0.7])
            rules.update(0.8, [])
            result = _walk(rules, [x, x, 0.3, 0.3], start=at)
            self.assertEqual(result[0].kind, "right")
            self.assertFalse(any(e.kind in {"enter", "dwell"} for e in result))

    def test_low_score_duplicate_and_time(self) -> None:
        """跟踪器未确认编号与低分检测不创建人数，重复样本拒绝且不污染后续观测。"""
        rules = Rules("v", None, ())
        counts, _ = rules.update(10., [_track(0.6, identity=-1), _track(0.4, score=0.2)])
        self.assertEqual(counts, {"v": 0})
        with self.assertRaises(ValueError):
            rules.update(10., [])
        with self.assertRaises(ValueError):
            rules.update(10.1, [_track(0.4), _track(0.6)])
        self.assertEqual(rules.update(10.1, [_track(0.5)])[0], {"v": 1})
