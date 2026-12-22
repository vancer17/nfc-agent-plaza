"""门店交接验收。仅构造虚拟轨迹和合成分数，时间轴与实时消费使用同一入口。"""

from importlib.util import find_spec
from pathlib import Path
from unittest import TestCase, skipUnless

from traffic.association import Association, Route, _assign, parse_association
from traffic.types import Track


def _route(**patch: object) -> Route:
    """给合成场景分配已验证的两块交接区及两路时钟上界。"""
    spec: dict[str, object] = {
        "from": "A", "to": "B", "verified": True,
        "exit": [.8, 0, 1, 1], "entry": [0, 0, .2, 1],
        "travel_s": [.5, 2], "offset_s": [0, 0], "uncertainty_s": [.05, .05],
    }
    route = parse_association(spec | patch, {"A", "B"})
    if route is None:
        raise AssertionError("应启用验证路线")
    return route


def _track(key: int, x: float, position: bool = True) -> Track:
    """生成足点落在给定横坐标的确认轨迹，左右交接区在相反端。"""
    return Track(key, (544 * x - 20, 50, 544 * x + 20, 200), .94, position_valid=position)


def _run(engine: Association, *, stop: int = 35, out_count: int = 1, in_count: int = 1,
         entry_tick: int = 8, change: int = -1, degraded: int = -1, position: bool = True) -> dict[str, int]:
    """以两路交错的 5 FPS 推进，可选多人、切代、降级或不同步的抵达时刻。"""
    for tick in range(stop):
        exits = [_track(k, .5 if tick == 1 else .9, position) for k in range(out_count)] if 1 <= tick <= 3 else []
        arrivals = ([_track(k, .1 if tick == entry_tick else .6, position) for k in range(in_count)]
                    if entry_tick <= tick <= entry_tick + 2 else [])
        engine.update("A", "a1" if change <= tick and change >= 0 else "a0", tick / 5., exits,
                      degraded=tick == degraded)
        engine.update("B", "b", tick / 5., arrivals)
    return engine.report()


class RouteTest(TestCase):
    """只有完整配置且有授权的门店机位允许参与交接。"""

    def test_opt_in(self) -> None:
        """空配置默认关闭，校验真实布尔值、合法窗、授权范围及路径。"""
        self.assertIsNone(parse_association(None, {"A", "B"}))
        for patch in ({"verified": 1}, {"to": "A"}, {"to": "C"}, {"exit": [0, 0, 1, 1]},
                      {"travel_s": [.5, .6]}, {"offset_s": [float("nan"), 0]},
                      {"appearance": {"authorized": False, "model": "/tmp/m.xml",
                                      "threshold": .7, "margin": .1}}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                _route(**patch)
        route = _route(appearance={"authorized": True, "model": "/tmp/m.xml",
                                   "threshold": .7, "margin": .1})
        self.assertEqual(route.appearance.model if route.appearance else None, Path("/tmp/m.xml"))


@skipUnless(find_spec("scipy"), "需安装门店分析环境")
class AssociationTest(TestCase):
    """验证窗闭合、双向歧义、时间校正、编号复用、模型和容量降级。"""

    def test_position_evidence_required(self) -> None:
        """强人体框但未核准定位区域，不能产生足点交接端点。"""
        report = _run(Association(_route()), position=False)
        self.assertEqual((report["accepted"], report["pending"], report["unknown"], report["arrivals_only"]),
                         (0, 0, 0, 0))

    def test_mutual_preference(self) -> None:
        """空位保住高分配对，首选与次选近似时不按列表顺序选择。"""
        self.assertEqual(_assign([[.97, .65], [.64, .05]], .7, .05), [(0, 0)])
        self.assertEqual(_assign([[.92, .90], [.89, .91]], .7, .05), [])
        self.assertEqual(_assign([[.92], [.91]], .7, .05), [])
        self.assertEqual(_assign([[.89, .9]], .7, .05), [])
        self.assertEqual(_assign([[.93, .14], [.33, .92], [.52, .04]], .7, .05), [(0, 0), (1, 1)])

    def test_wait_and_reset(self) -> None:
        """抵达后仍需等待其他候选，之后只有一个可判定交接，重置保留计数。"""
        engine = Association(_route())
        report = _run(engine, stop=13)
        self.assertEqual((report["accepted"], report["pending"]), (0, 1))
        engine.reset()
        self.assertEqual((engine.report()["unknown"], engine.report()["pending"]), (1, 0))
        _run(engine)
        engine.reset()
        self.assertEqual(engine.report()["accepted"], 1)
        self.assertTrue(all(type(value) is int for value in engine.report().values()))

    def test_ties_both_ways_and_no_match(self) -> None:
        """一对多和多对一均不强配，缺少对侧时只报告本侧未知。"""
        for left, right in [(1, 0), (0, 1), (1, 2), (2, 1)]:
            report = _run(Association(_route()), out_count=left, in_count=right)
            self.assertEqual(report["accepted"], 0)
            self.assertEqual(report["unknown"], left)
            self.assertEqual(report["arrivals_only"], right)
            self.assertEqual(report["ambiguous"], left if right else 0)

    def test_error_bars_and_clock_correction(self) -> None:
        """相对时差靠近通行窗边界时拒配，已校正的时钟可恢复符合条件的交接。"""
        self.assertEqual(_run(Association(_route()), entry_tick=13)["accepted"], 0)
        shifted = Association(_route(offset_s=[0, -1]))
        self.assertEqual(_run(shifted, entry_tick=13)["accepted"], 1)
        self.assertEqual(_run(Association(_route()), entry_tick=2)["accepted"], 0)

    def test_continuity(self) -> None:
        """断流切代、负载降级或新实例复用本地编号，不可拼接旧端点。"""
        for report in (_run(Association(_route()), change=7), _run(Association(_route()), degraded=7)):
            self.assertEqual((report["accepted"], report["unknown"]), (0, 1))
        engine = Association(_route())
        engine.update("A", "a", 1., [_track(n, .5) for n in range(65)])
        self.assertEqual(engine.report()["degraded"], 1)

    def test_no_replacement_after_late_arrival(self) -> None:
        """已有抵达候选时，迟到的第二条抵达仍应进入同一次歧义检查。"""
        engine = Association(_route())
        _run(engine, stop=11)
        for i in range(11, 36):
            engine.update("A", "a0", i / 5., [])
            engine.update("B", "b", i / 5., [_track(8, .1 if i == 11 else .5)] if i in (11, 12) else [])
        self.assertEqual(engine.report()["ambiguous"], 1)
        self.assertEqual(engine.report()["accepted"], 0)

    def test_busy_exit_without_arrivals(self) -> None:
        """出发窗口连续相交时，已到期但没有任何抵达候选的旧片段仍应及时释放。"""
        engine = Association(_route())
        for tick in range(80):
            targets = [_track(tick // 5, .5 if tick % 5 == 0 else .9)] if tick % 5 < 3 else []
            engine.update("A", "a", tick / 5., targets)
            engine.update("B", "b", tick / 5., [])
        report = engine.report()
        self.assertEqual(report["accepted"], 0)
        self.assertGreaterEqual(report["unknown"], 10)
        self.assertEqual(report["unknown"] + report["pending"], 16)
