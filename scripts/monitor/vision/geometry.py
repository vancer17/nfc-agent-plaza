"""门店标定几何。所有坐标相对于同一分析画幅，不涉及跨机位投影或图像持久化。"""

from math import isfinite

from .contracts import Door, Point, Polygon

_EPS = 1e-9  # 与前端标定契约保持一致的归一化坐标舍入容差。


def _valid(point: Point) -> bool:
    """仅允许分析画面内的二维有限坐标，排除隐式转换的布尔值。"""
    return len(point) == 2 and all(
        type(v) in (int, float) and isfinite(v) and 0 <= v <= 1 for v in point
    )


def _cross(a: Point, b: Point, p: Point) -> float:
    """返回向量 AB、AP 的有向面积，用符号区分线的两侧。"""
    return (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])


def side(a: Point, b: Point, p: Point) -> int:
    """按有向直线 AB 判断足点 P 的侧别，落在直线上返回零。"""
    value = _cross(a, b, p)
    return 1 if value >= _EPS else -1 if value <= -_EPS else 0


def _between(a: Point, b: Point, p: Point) -> bool:
    """已知三点共线，判断 P 是否落在闭线段 AB 上。"""
    return all(min(a[i], b[i]) - _EPS <= p[i] <= max(a[i], b[i]) + _EPS for i in (0, 1))


def _intersects(a: Point, b: Point, c: Point, d: Point) -> bool:
    """检测非邻接边的相穿、相切与共线重叠。"""
    ab_c, ab_d, cd_a, cd_b = side(a, b, c), side(a, b, d), side(c, d, a), side(c, d, b)
    return (
        ab_c * ab_d < 0
        and cd_a * cd_b < 0
        or ab_c == 0
        and _between(a, b, c)
        or ab_d == 0
        and _between(a, b, d)
        or cd_a == 0
        and _between(c, d, a)
        or cd_b == 0
        and _between(c, d, b)
    )


def validate_polygon(polygon: Polygon) -> None:
    """在装配规则前拒绝越界、重复、退化、自交或折返的区域边界。"""
    if not 3 <= len(polygon) <= 64 or not all(_valid(p) for p in polygon):
        raise ValueError("区域须由 3 至 64 个画面内的归一化顶点组成")
    if len(set(polygon)) != len(polygon):
        raise ValueError("区域顶点重复")
    area = 0.0
    for i, b in enumerate(polygon):
        a, previous = polygon[i - 1], polygon[i - 2]
        if side(previous, a, b) == 0 and not _between(previous, b, a):
            raise ValueError("区域边界存在折返")
        area += _cross((0.0, 0.0), a, b)
        for j in range(i + 2, len(polygon)):
            if (i or j != len(polygon) - 1) and _intersects(
                a, b, polygon[j - 1], polygon[j]
            ):
                raise ValueError("区域边界自交")
    if abs(area) <= 1e-8:
        raise ValueError("区域面积无效")


def validate_door(door: Door) -> None:
    """门线必须有长度，内外两个确认区分别位于其所在直线的不同一侧。"""
    if (
        len(door.line) != 2
        or not all(_valid(p) for p in door.line)
        or door.line[0] == door.line[1]
    ):
        raise ValueError("门线需要两个不同的画面内端点")
    for polygon in (door.inside, door.outside):
        validate_polygon(polygon)
    inside = {side(*door.line, p) for p in door.inside} - {0}
    outside = {side(*door.line, p) for p in door.outside} - {0}
    if len(inside) != 1 or len(outside) != 1 or inside == outside:
        raise ValueError("门内与门外确认区应明确分处门线两侧")


def near_segment(a: Point, b: Point, p: Point, margin: float) -> bool:
    """足点是否靠近已校验的有限非零线段，越过端点后按到端点的距离算。"""
    x, y = p
    dx, dy = b[0] - a[0], b[1] - a[1]
    ratio = min(
        1.0, max(0.0, ((x - a[0]) * dx + (y - a[1]) * dy) / (dx * dx + dy * dy))
    )
    return (x - a[0] - ratio * dx) ** 2 + (y - a[1] - ratio * dy) ** 2 <= margin**2


ZONE_MARGIN = 0.005  # 归一化坐标下的区域边缘缓冲。


def position(polygon: Polygon, p: Point, margin: float = 0.0) -> int:
    """奇偶射线判断凹凸区域，距有限边不足缓冲宽度时返回零供滞回判定。"""
    x, y = p
    inside = False
    a = polygon[-1]
    for b in polygon:
        if margin:
            if near_segment(a, b, p, margin):
                return 0
        elif side(a, b, p) == 0 and _between(a, b, p):
            return 0
        if (a[1] > y) != (b[1] > y) and x < a[0] + (b[0] - a[0]) * (y - a[1]) / (
            b[1] - a[1]
        ):
            inside = not inside
        a = b
    return 1 if inside else -1


def contains(polygon: Polygon, point: Point) -> bool:
    """用于确认区与排除区，边界也属于多边形。"""
    return position(polygon, point) >= 0


def crossing(line: tuple[Point, Point], p: Point, q: Point) -> float | None:
    """返回轨迹 PQ 到门线开线段的插值比例。擦过端点、绕行或沿线移动均不足以确定过门。"""
    a, b = line
    if side(p, q, a) * side(p, q, b) >= 0 or side(a, b, p) * side(a, b, q) > 0:
        return None
    start, end = _cross(a, b, p), _cross(a, b, q)
    return min(1.0, max(0.0, start / (start - end)))
