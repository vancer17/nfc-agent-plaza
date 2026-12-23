"""以合成脚点和视频秒时间戳验证门店监控试算，不使用视频、模型或网络。"""

import unittest

if __package__:
    from .analytics import Analytics
else:
    from analytics import Analytics


def person(y: float, x: float = 0.5, key: int = 1) -> dict:
    """生成归一化脚点，默认沿门线中点的纵向行走。"""
    return {"id": key, "x": x, "y": y}


def gate(a: tuple = (0.2, 0.5), b: tuple = (0.8, 0.5), reverse: bool = False) -> Analytics:
    """在非正方形原画上建立指定方向的有限门线。"""
    return Analytics({
        "width": 1920, "height": 1080, "zones": [],
        "line": {"a": dict(zip("xy", a)), "b": dict(zip("xy", b)), "reverse": reverse},
    })


def regions(overlap: bool = False) -> Analytics:
    """设置包含边界的矩形，可叠加一个顶点顺序相反的凹多边形。"""
    zones = [{
        "id": "hall", "name": "前厅",
        "points": [{"x": x, "y": y} for x, y in [(0.2, 0.2), (0.8, 0.2), (0.8, 0.8), (0.2, 0.8)]],
    }]
    if overlap:
        zones.append({
            "id": "aisle", "name": "过道",
            "points": [{"x": x, "y": y} for x, y in [
                (0, 0), (0, 1), (0.4, 1), (0.4, 0.4), (1, 0.4), (1, 0),
            ]],
        })
    return Analytics({"width": 720, "height": 1280, "line": None, "zones": zones})


class TestLine(unittest.TestCase):
    """有限门线的方向、稳定性与轨迹连续性。"""

    def test_in_out_and_turn_back(self) -> None:
        """进一次、出一次，再同侧折返，压线不重复累计。"""
        counter = gate()
        for i, y in enumerate([0.2, 0.3, 0.5, 0.6, 0.7, 0.8, 0.55, 0.5, 0.4, 0.3, 0.46, 0.5, 0.4, 0.2]):
            result = counter.update(i / 5, [person(y)])
            self.assertEqual((result["entered"], result["exited"]), (int(i >= 4), int(i >= 9)))

    def test_direction(self) -> None:
        """竖线默认向左进，斜线按原画坐标判定，反向设置互换进出。"""
        for a, b, path in [
            ((0.5, 0.2), (0.5, 0.8), [person(0.5, x) for x in (0.8, 0.65, 0.4, 0.2)]),
            ((0.2, 0.2), (0.8, 0.8), [person(y) for y in (0.2, 0.35, 0.7, 0.8)]),
        ]:
            for reverse in (False, True):
                with self.subTest(a=a, reverse=reverse):
                    counter = gate(a, b, reverse)
                    for i, point in enumerate(path):
                        result = counter.update(i / 5, [point])
                    self.assertEqual((result["entered"], result["exited"]), (int(not reverse), int(reverse)))

    def test_finite_segment(self) -> None:
        """交点落在端点有效，绕过端点沿缓冲带回到门内无效。"""
        for x in (0.1, 0.2, 0.8, 0.9):
            with self.subTest(x=x):
                counter = gate()
                path = [person(0.2), person(0.3), person(0.495, x), person(0.505, x), person(0.7), person(0.8)]
                for i, point in enumerate(path):
                    result = counter.update(i / 5, [point])
                self.assertEqual(result["entered"], int(0.2 <= x <= 0.8))

    def test_jitter_and_unstable_positions(self) -> None:
        """起始压线、带内抖动、单帧跳变、同帧重复 ID 都不能构成稳定穿越。"""
        counter = gate()
        for i, y in enumerate([0.5, 0.3, 0.7, 0.8, 0.495, 0.495, 0.505, 0.3, 0.7, 0.8]):
            result = counter.update(i / 8, [person(y), person(y)])
            self.assertEqual((result["entered"], result["exited"]), (0, 0))
            self.assertEqual(len(result["people"]), 1)

    def test_continuity(self) -> None:
        """同 ID 只容忍一次短暂漏检，长断轨、切换 ID、时间跳变后不能跨帧记入。"""
        for misses, gap, key, expected in [
            (1, 0.35, 1, 1), (1, 0.36, 1, 0), (2, 0.3, 1, 0), (0, 0.2, 2, 0),
            (0, 1.01, 1, 0), (0, -0.1, 1, 0),
        ]:
            with self.subTest(misses=misses, gap=gap, key=key):
                counter = gate()
                counter.update(0, [person(0.3)])
                counter.update(0.2, [person(0.4)])
                for i in range(misses):
                    self.assertEqual(counter.update(0.3 + i / 10, [])["people"], [])
                counter.update(0.2 + gap, [person(0.7, key=key)])
                result = counter.update(0.4 + gap, [person(0.8, key=key)])
                self.assertEqual(result["entered"], expected)


class TestRegions(unittest.TestCase):
    """区域边界、当前人数、访问次数和停留样本的统计口径。"""

    def test_complete_visits_only(self) -> None:
        """首次出现只显示已观察时长，后续两次完整停留以视频时间计算均值。"""
        counter = regions()
        counter.update(1, [person(0.3)])
        first = counter.update(1.5, [person(0.4)])
        self.assertEqual(first["people"], [{"id": 1, "dwell": {"hall": 0.5}}])
        self.assertEqual(counter.update(2, [person(0.9)])["zones"], [{
            "id": "hall", "current": 0, "visits": 0, "completed": 0, "averageSeconds": None,
        }])
        counter.update(2.5, [person(0.4)])
        counter.update(3.5, [person(0.1)])
        counter.update(4, [person(0.4)])
        during = counter.update(4.75, [person(0.4)])
        self.assertEqual(during["zones"][0]["averageSeconds"], 1.0)
        self.assertEqual(counter.update(5.5, [person(0.1)])["zones"], [{
            "id": "hall", "current": 0, "visits": 2, "completed": 2, "averageSeconds": 1.25,
        }])

    def test_boundary_and_overlap(self) -> None:
        """多边形的顶点和边计入区域，凹口除外，重叠区域有独立的停留起点。"""
        counter = regions(overlap=True)
        counter.update(0, [person(0.9, 0.9)])
        counter.update(0.25, [person(0.8, 0.8)])
        result = counter.update(0.5, [person(0.4, 0.6), person(0, 0, 2), person(0.5, 0.5, 3)])
        self.assertEqual(result["people"], [
            {"id": 1, "dwell": {"hall": 0.25, "aisle": 0.0}},
            {"id": 2, "dwell": {"aisle": 0.0}},
            {"id": 3, "dwell": {"hall": 0.0}},
        ])
        self.assertEqual([z["current"] for z in result["zones"]], [2, 2])
        done = counter.update(0.75, [person(0.9, 0.9)])
        self.assertEqual([z["averageSeconds"] for z in done["zones"]], [0.5, 0.25])

    def test_missing_observations(self) -> None:
        """漏检帧不占当前人数，短暂恢复可续算，轨迹结束及长间隔均不补记离开。"""
        counter = regions()
        counter.update(0, [person(0.1)])
        counter.update(0.25, [person(0.4)])
        self.assertEqual(counter.update(0.375, [])["zones"][0]["current"], 0)
        self.assertEqual(counter.update(0.5, [person(0.5)])["people"][0]["dwell"], {"hall": 0.25})
        counter.update(0.625, [])
        counter.update(0.75, [])
        self.assertEqual(counter.update(0.8, [person(0.4)])["people"][0]["dwell"], {"hall": 0.0})
        counter.update(1, [person(0.1)])
        counter.update(1.5, [person(0.4)])
        self.assertEqual(counter.update(3, [person(0.1)])["zones"], [{
            "id": "hall", "current": 0, "visits": 2, "completed": 0, "averageSeconds": None,
        }])


if __name__ == "__main__":
    unittest.main()
