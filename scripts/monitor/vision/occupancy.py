"""单帧空间人数。只使用无编号的位置观测，不沿用访问次数、出入事件或会话计时。"""

from collections import deque
from dataclasses import dataclass
from typing import Protocol

from .contracts import Point, Polygon
from .geometry import contains
from .heat import HEIGHT, WIDTH


@dataclass(frozen=True, slots=True)
class Observation:
    """已经去重的检测位置。保持框没有新的观测，不能当作确知有人或无人。"""

    xyxy: tuple[float, float, float, float]
    measured: bool = True


@dataclass(frozen=True, slots=True)
class Location:
    """落点及其纵向可能范围，均使用当前标定的归一化坐标。"""

    point: Point
    lower: float
    measured: bool


class Locator(Protocol):
    """P6 可替换为经独立标定验证的定位器，仍然只输出本帧位置，不要求身份。"""

    def locate(
        self, at: float, observations: list[Observation], *, gap: bool
    ) -> list[Location]: ...


# 参考尺度只在短时间、邻近图像位置有效。每个时间片至多保留一组无编号检测。
_REFERENCE_SECONDS = 6.0
_SAMPLE_SECONDS = 0.4


class LocalScale:
    """用近期同一画面位置的可见高度约束落点，不把人体框收缩直接解释为地面移动。"""

    def __init__(self) -> None:
        self._samples: deque[tuple[float, list[tuple[float, float, float, float]]]] = (
            deque()
        )

    def locate(
        self, at: float, observations: list[Observation], *, gap: bool
    ) -> list[Location]:
        if gap:
            self._samples.clear()
        while self._samples and at - self._samples[0][0] > _REFERENCE_SECONDS:
            self._samples.popleft()
        samples = []
        result = []
        for item in observations:
            left, top, right, bottom = item.xyxy
            x, width, height = (left + right) / 2, right - left, bottom - top
            # 每个时刻只取一个邻近参考，至少两个独立时刻共同支持才扩大范围。
            # 不用轨迹号。缺少可比尺度时退化到实测框底，不能凭空重建遮挡部分。
            high = second = height
            for _, group in self._samples:
                best = height
                for u, v, w, h in group:
                    if h > best and abs(u - x) <= w / 4 and abs(v - top) <= h / 12:
                        best = h
                if best >= high:
                    second, high = high, best
                elif best > second:
                    second = best
            result.append(Location((x, bottom), min(1.0, top + second), item.measured))
            if item.measured:
                samples.append((x, top, width, height))
        if not self._samples or at - self._samples[-1][0] >= _SAMPLE_SECONDS - 1e-6:
            self._samples.append((at, samples))
        return result


@dataclass(frozen=True, slots=True)
class Reading:
    """区域互相独立，可能重叠。人数和不确定人数分别给出。"""

    counts: dict[str, tuple[int, int]]
    cells: tuple[int, ...]


def _touches(poly: Polygon, x: float, top: float, bottom: float) -> bool:
    """可能位置为垂直线段。只查两端会漏掉中间穿过的狭长区域或凹口。"""
    a, b = poly[-1]
    for c, d in poly:
        if min(a, c) <= x <= max(a, c):
            if a == c:
                if min(b, d) <= bottom and max(b, d) >= top:
                    return True
            elif top <= b + (d - b) * (x - a) / (c - a) <= bottom:
                return True
        a, b = c, d
    return False


def measure(zones: dict[str, Polygon], locations: list[Location]) -> Reading:
    """位置范围跨界时该区样本不可用。单个候选可以影响多个重叠区，但热力只加一次。"""
    counts = {}
    for key, polygon in zones.items():
        current = uncertain = 0
        for p in locations:
            x, y = p.point
            if p.lower > y and _touches(polygon, x, y, p.lower):
                uncertain += 1
            elif contains(polygon, p.point):
                if p.measured:
                    current += 1
                else:
                    uncertain += 1
        counts[key] = current, uncertain
    # 热力展示观测位置，不把保持框当成新的实测，也不受当前 ROI 划分方式影响。
    cells = tuple(
        min(int(p.point[1] * HEIGHT), HEIGHT - 1) * WIDTH
        + min(int(p.point[0] * WIDTH), WIDTH - 1)
        for p in locations
        if p.measured
    )
    return Reading(counts, cells)
