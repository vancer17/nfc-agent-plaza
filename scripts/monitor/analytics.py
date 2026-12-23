"""门店监控试算。仅消费单个会话的标定规则和已跟踪脚点，不读取视频或保存轨迹历史。"""

from dataclasses import dataclass, field
from math import hypot, isfinite


# 原画左上角为原点，几何计算统一使用像素坐标。
Point = tuple[float, float]
# 线两侧各留画面短边的 1%，作为脚点抖动缓冲。
_MARGIN_RATIO = 0.01
# 连续输入帧之间超过此秒数，旧轨迹全部截断。
_MAX_FRAME_GAP = 1.0
# 仅允许遗漏一帧，且两次实际观测的时间差不能超过此秒数。
_MAX_MISSED_GAP = 0.35
# 消除浮点误差对边界、端点和时间阈值判断的影响。
_EPSILON = 1e-8


@dataclass
class _Track:
    """单条轨迹仅保留上一观测、过线确认状态和仍在进行的各区停留。"""

    last_seen: float
    missed: bool = False
    distance: float = 0.0
    along: float = 0.0
    stable: int = 0
    candidate: int = 0
    crossed: bool = False
    # 区域 ID 对应首次在区内观测到的时刻、是否看到了从区外进入的过程。
    stays: dict[str, tuple[float, bool]] = field(default_factory=dict)


class _Gate:
    """将脚点投影到有向线段，沿 (-dy, dx) 方向为进入，反转时取相反方向。"""

    def __init__(self, a: Point, b: Point, reverse: bool, margin: float) -> None:
        """预计算线段方向和长度，使抖动阈值和过线位置均以原画像素度量。"""
        self.a = a
        dx, dy = b[0] - a[0], b[1] - a[1]
        self.length = hypot(dx, dy)
        if self.length <= _EPSILON:
            raise ValueError("统计线的两个端点不能重合")
        self.ux, self.uy = dx / self.length, dy / self.length
        self.direction = -1 if reverse else 1
        self.margin = margin

    def observe(self, state: _Track, point: Point) -> int:
        """逐帧确认同一轨迹是否穿过有限线段，返回 1 进入、-1 离开或 0 无事件。"""
        x, y = point[0] - self.a[0], point[1] - self.a[1]
        distance = (self.ux * y - self.uy * x) * self.direction
        if abs(distance) <= _EPSILON:
            distance = 0.0
        along = self.ux * x + self.uy * y

        # 只看实际穿过直线的相邻两帧。沿延长线绕过端点后再走回门口不能补记。
        if state.stable * distance < 0 <= state.stable * state.distance:
            fraction = state.distance / (state.distance - distance)
            intersection = state.along + (along - state.along) * fraction
            state.crossed = -_EPSILON <= intersection <= self.length + _EPSILON
        state.distance, state.along = distance, along

        # 起点和终点均须在缓冲带外连续观测两次，同侧折返、压线和单帧跳变不记。
        side = 0 if abs(distance) <= self.margin else (1 if distance > 0 else -1)
        if not side or side == state.stable:
            state.candidate = 0
        elif side != state.candidate:
            state.candidate = side
        else:
            event = side if state.crossed else 0
            state.stable, state.candidate, state.crossed = side, 0, False
            return event
        return 0


@dataclass
class _Zone:
    """每个区域独立维护访问次数和完整停留总量，支持重叠和凹多边形。"""

    id: str
    points: list[Point]
    bounds: tuple[float, float, float, float] = field(init=False)
    visits: int = 0
    completed: int = 0
    seconds: float = 0.0

    def __post_init__(self) -> None:
        """预计算外接矩形，排除远离区域的脚点，减少边缘 CPU 逐边求交的次数。"""
        xs, ys = zip(*self.points)
        self.bounds = (min(xs) - _EPSILON, min(ys) - _EPSILON, max(xs) + _EPSILON, max(ys) + _EPSILON)

    def contains(self, point: Point) -> bool:
        """水平射线按奇偶性判定区域，落在边或顶点上均算区内。"""
        x, y = point
        left, top, right, bottom = self.bounds
        if not (left <= x <= right and top <= y <= bottom):
            return False
        inside = False
        for i, (ax, ay) in enumerate(self.points):
            bx, by = self.points[i - 1]
            dx, dy = bx - ax, by - ay
            cross = dx * (y - ay) - dy * (x - ax)
            if (
                abs(cross) <= _EPSILON * max(1.0, abs(dx), abs(dy))
                and min(ax, bx) - _EPSILON <= x <= max(ax, bx) + _EPSILON
                and min(ay, by) - _EPSILON <= y <= max(ay, by) + _EPSILON
            ):
                return True
            # 纵向采用半开区间，射线经过顶点时不会把相邻边重复计入。
            if (ay > y) != (by > y) and (cross > 0) == (dy > 0):
                inside = not inside
        return inside

    def observe(self, state: _Track, point: Point, timestamp: float, first: bool) -> float | None:
        """返回本次可见停留秒数，只有观察到区外、区内、区外的完整记录才进入均值。"""
        if self.contains(point):
            if self.id not in state.stays:
                state.stays[self.id] = (timestamp, not first)
                if not first:
                    self.visits += 1
            return timestamp - state.stays[self.id][0]

        stay = state.stays.pop(self.id, None)
        if stay and stay[1]:
            self.completed += 1
            self.seconds += timestamp - stay[0]
        return None


class Analytics:
    """单一标定版本的累计统计。新会话或更换规则时由调用方重新构造。"""

    def __init__(self, rule: dict) -> None:
        """接收已校验的原画尺寸、可选统计线和区域，预先还原归一化坐标。"""
        self._width, self._height = rule["width"], rule["height"]
        self._gate = None
        if line := rule["line"]:
            self._gate = _Gate(
                self._pixels(line["a"]), self._pixels(line["b"]), line["reverse"],
                min(self._width, self._height) * _MARGIN_RATIO,
            )
        self._zones = [
            _Zone(zone["id"], [self._pixels(p) for p in zone["points"]])
            for zone in rule["zones"]
        ]
        self._entered = self._exited = 0
        self._tracks: dict[int, _Track] = {}
        self._last_frame: float | None = None

    def _pixels(self, point: dict) -> Point:
        """将标定点或行人脚点转换到同一原画坐标系。"""
        return point["x"] * self._width, point["y"] * self._height

    def update(self, timestamp: float, tracks: list[dict]) -> dict:
        """输入视频秒时间戳和当前可见轨迹，输出累计进出、区域汇总和当前逐人停留。"""
        if not isfinite(timestamp):
            raise ValueError("视频时间戳无效")
        if self._last_frame is not None and not 0 < timestamp - self._last_frame <= _MAX_FRAME_GAP:
            self._tracks.clear()
        self._last_frame = timestamp
        previous, self._tracks = self._tracks, {}
        people = []
        for track in tracks:
            key = track["id"]
            if key in self._tracks or not (0 <= track["x"] <= 1 and 0 <= track["y"] <= 1):
                continue
            state = previous.pop(key, None)
            if state and state.missed and timestamp - state.last_seen > _MAX_MISSED_GAP + _EPSILON:
                state = None
            first = state is None
            if state is None:
                state = _Track(timestamp)
            state.last_seen, state.missed = timestamp, False
            self._tracks[key] = state
            point = self._pixels(track)
            if self._gate:
                event = self._gate.observe(state, point)
                if event == 1:
                    self._entered += 1
                elif event == -1:
                    self._exited += 1
            dwell = {}
            for zone in self._zones:
                seconds = zone.observe(state, point, timestamp, first)
                if seconds is not None:
                    dwell[zone.id] = seconds
            people.append({"id": key, "dwell": dwell})

        # 漏检帧不计当前人数。最多暂存一帧的未匹配轨迹，不把消失误记成离区。
        for key, state in previous.items():
            if not state.missed and timestamp - state.last_seen <= _MAX_MISSED_GAP + _EPSILON:
                state.missed = True
                self._tracks[key] = state

        return {
            "entered": self._entered,
            "exited": self._exited,
            "zones": [{
                "id": zone.id,
                "current": sum(zone.id in person["dwell"] for person in people),
                "visits": zone.visits,
                "completed": zone.completed,
                "averageSeconds": zone.seconds / zone.completed if zone.completed else None,
            } for zone in self._zones],
            "people": people,
        }
