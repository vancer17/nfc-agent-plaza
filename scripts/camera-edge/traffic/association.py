"""P1-F 门店短时交接。仅处理一对已核验的非重叠机位，独立于单镜客流结算。"""

from collections import deque
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from math import hypot, isfinite, sumprod
from pathlib import Path

from .types import Track

type _Rect = tuple[float, float, float, float]  # 交接框，归一化 xyxy。
type _Vector = tuple[float, ...]  # 内存中的单位向量。

_LOSS = .6  # 连续有效画面中，等待短遮挡目标重新出现的秒数。
_ENTRY = 2.  # 从目标机位入口向内部移动的核对时限。
_LIMIT = 64  # 每路活跃片段上限，也是待分配端点总上限。
_TTL = 45.  # 不让连续人流无限延长一个候选集合的寿命。


@dataclass(frozen=True, slots=True)
class Appearance:
    """另经授权、在门店校准过的外观模型路径与相似度要求。"""

    model: Path
    threshold: float
    margin: float


@dataclass(frozen=True, slots=True)
class Route:
    """一条出发到抵达的已确认路线，offset 为要加到两路 UTC 的校正量。"""

    channels: tuple[str, str]
    gates: tuple[_Rect, _Rect]
    travel: tuple[float, float]
    offset: tuple[float, float]
    error: float
    appearance: Appearance | None


def _number(value: object, limit: float) -> float:
    """将限定绝对值的有限 JSON 数字转换为秒数、相似度或坐标。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not abs(value) <= limit:
        raise ValueError("跨镜参数必须是范围内的有限数")
    return float(value)


def _pair(value: object, limit: float) -> tuple[float, float]:
    """要求上下游参数成对提供，不隐含任何默认时钟对齐。"""
    if not isinstance(value, list) or len(value) != 2:
        raise ValueError("跨镜配置缺少一对参数")
    return _number(value[0], limit), _number(value[1], limit)


def _gate(value: object) -> _Rect:
    """检查交接框位于画面内，拒绝无法核对移动方向的全幅框。"""
    if not isinstance(value, list) or len(value) != 4:
        raise ValueError("交接框需要四个坐标")
    x1, y1, x2, y2 = (_number(v, 1) for v in value)
    if not (0 <= x1 < x2 and 0 <= y1 < y2 and (x2 - x1) * (y2 - y1) < 1):
        raise ValueError("交接框范围无效")
    return x1, y1, x2, y2


def parse_association(raw: object, channels: set[str]) -> Route | None:
    """校验门店已启用通道、交接方向和测量误差，省略配置时完全关闭。"""
    if raw is None:
        return None
    required = {"from", "to", "exit", "entry", "travel_s", "offset_s", "uncertainty_s", "verified"}
    if not isinstance(raw, dict) or set(raw) - {"appearance"} != required or raw["verified"] is not True:
        raise ValueError("需要已核验的非重叠机位交接配置")
    start, end = raw["from"], raw["to"]
    if (not isinstance(start, str) or not isinstance(end, str)
            or start == end or start not in channels or end not in channels):
        raise ValueError("交接机位必须是不同的已启用通道")
    travel = _pair(raw["travel_s"], 20)
    uncertainty = _pair(raw["uncertainty_s"], 2)
    if min(uncertainty) < 0 or travel[0] <= 0 or travel[1] - travel[0] <= 2 * sum(uncertainty):
        raise ValueError("通行时间窗或时钟误差无效")
    appearance = None
    if "appearance" in raw:
        spec = raw["appearance"]
        if (not isinstance(spec, dict) or set(spec) != {"authorized", "model", "threshold", "margin"}
                or spec["authorized"] is not True or not isinstance(spec["model"], str)):
            raise ValueError("外观功能需单独授权及校准")
        model = Path(spec["model"])
        threshold, margin = _number(spec["threshold"], 1), _number(spec["margin"], 1)
        if not model.is_absolute() or model.suffix != ".xml" or not 0 < threshold < 1 or margin <= 0:
            raise ValueError("外观模型路径或匹配参数无效")
        appearance = Appearance(model, threshold, margin)
    return Route((start, end), (_gate(raw["exit"]), _gate(raw["entry"])), travel,
                 _pair(raw["offset_s"], 60), sum(uncertainty), appearance)


@dataclass(slots=True)
class _Span:
    """同代本地编号的连续观测，仅保留核对方向、时刻和质量必需的状态。"""

    first: float
    last: float
    in_gate: bool = False
    outside_seen: bool = False
    samples: list[tuple[float, _Vector]] = field(default_factory=list)

    def vector(self) -> _Vector | None:
        """至少两次可靠观测才合成归一化外观描述，拒绝零向量。"""
        if len(self.samples) < 2:
            return None
        sums = [sum(values) for values in zip(*(v for _, v in self.samples), strict=True)]
        norm = hypot(*sums)
        return tuple(v / norm for v in sums) if norm > 0 else None


@dataclass(frozen=True, slots=True)
class _Endpoint:
    """离开或抵达交接框的一次观测，释放本地编号后只保留短期候选证据。"""

    departure: bool
    at: float
    directed: bool
    vector: _Vector | None


def _assign(scores: list[list[float]], threshold: float, margin: float) -> list[tuple[int, int]]:
    """SciPy 最大权分配，额外空位允许全部拒配，复核行列双方首选分差。"""
    from scipy.optimize import linear_sum_assignment

    if not scores or not scores[0]:
        return []
    width = len(scores[0])
    augmented = [row + [threshold] * len(scores) for row in scores]
    rows, cols = linear_sum_assignment(augmented, maximize=True)
    accepted = []
    for i, j in zip(rows.tolist(), cols.tolist(), strict=True):
        if j >= width or scores[i][j] <= threshold:
            continue
        rivals = scores[i][:j] + scores[i][j + 1:] + [row[j] for k, row in enumerate(scores) if k != i]
        if not rivals or scores[i][j] - max(rivals) >= margin:
            accepted.append((i, j))
    return accepted


def _score(route: Route, out: _Endpoint, arrival: _Endpoint) -> float | None:
    """明确不相容返回负分，证据不足返回未知，未知候选不得让相邻目标获益。"""
    earliest = arrival.at - out.at - route.error
    latest = arrival.at - out.at + route.error
    if latest < route.travel[0] or earliest > route.travel[1]:
        return -1.
    if not (out.directed and arrival.directed and route.travel[0] <= earliest and latest <= route.travel[1]):
        return None
    if route.appearance is None:
        # 仅有时空证据时，多条可行路线等权。不能按时间先后猜测配对。
        return 1.
    if out.vector is None or arrival.vector is None:
        return None
    return sumprod(out.vector, arrival.vector)


def _resolve(route: Route, exits: list[_Endpoint], entries: list[_Endpoint],
             review: Callable[[float, float | None], None] | None = None) -> tuple[int, int]:
    """一次性结算闭合的候选集合，返回接受数及有时间候选但因冲突拒绝的离开数。"""
    evidence = [[_score(route, out, entry) for entry in entries] for out in exits]
    # 缺少证据的竞争者既阻止同行候选，也阻止同列候选；不能删除缺测行后递补。
    threshold, margin = ((route.appearance.threshold, route.appearance.margin)
                         if route.appearance else (.5, .05))
    scores = [[1. if v is None else v for v in row] for row in evidence]
    pairs = _assign(scores, threshold, margin)
    accepted = {i: j for i, j in pairs if evidence[i][j] is not None}
    if review:
        for i, out in enumerate(exits):
            review(out.at, entries[accepted[i]].at if i in accepted else None)
    conflicts = sum(i not in accepted and any(v is None or v > threshold for v in row)
                    for i, row in enumerate(evidence))
    return len(accepted), conflicts


class Association:
    """门店单向短期交接窗口。两路均推进后才允许结算，对外只报告本次运行的总量。"""

    def __init__(self, route: Route, *, review: Callable[[float, float | None], None] | None = None) -> None:
        """按需装配外观模型。普通单镜服务及纯时空模式都不初始化额外推理请求。"""
        self.route = route
        self._review = review
        self._encoder = None
        if route.appearance:
            from .features import RetailEncoder
            self._encoder = RetailEncoder(route.appearance.model)
        self._budget: deque[float] = deque()
        self._requests = 0
        self._active: tuple[dict[int, _Span], dict[int, _Span]] = ({}, {})
        self._clocks: dict[int, tuple[str, float]] = {}
        self._points: list[_Endpoint] = []
        self._counts = {
            "accepted": 0, "unknown": 0, "ambiguous": 0, "arrivals_only": 0, "degraded": 0,
            "resets": 0, "samples": 0, "inference_errors": 0, "limited": 0,
        }

    def report(self) -> dict[str, int]:
        """已确认、无法确认、仍待核对均按出发端计数，未关联的抵达端单列。"""
        pending = sum(point.departure for point in self._points)
        pending += sum(span.in_gate for span in self._active[0].values())
        return dict(self._counts, pending=pending)

    def reset(self) -> None:
        """断流、撤权或重启时截断所有候选，不拼接旧编号，不抹除已结算的匿名计数。"""
        if self._review:
            for point in self._points:
                if point.departure:
                    self._review(point.at, None)
            for span in self._active[0].values():
                if span.in_gate:
                    self._review(span.last, None)
        self._counts["unknown"] += self.report()["pending"]
        self._counts["arrivals_only"] += sum(not point.departure for point in self._points)
        self._counts["resets"] += int(bool(self._clocks))
        self._points.clear()
        self._clocks.clear()
        for side in self._active:
            side.clear()

    def _sample(self, span: _Span, item: Track, tracks: Sequence[Track], frame: bytes | None) -> None:
        """近两秒最多保留四个样本，每帧至多两次请求，每个对齐秒滑动窗口至多十次。"""
        span.samples[:] = [(t, v) for t, v in span.samples if t >= span.last - _ENTRY]
        if self._encoder is None or frame is None:
            return
        if len(span.samples) >= 4 or (span.samples and span.last - span.samples[-1][0] < .09):
            return
        now = max(stamp for _, stamp in self._clocks.values())
        while self._budget and now - self._budget[0] >= 1:
            self._budget.popleft()
        if len(self._budget) >= 10 or self._requests >= 2:
            self._counts["limited"] += 1
            return
        self._budget.append(now)
        self._requests += 1
        try:
            vector = self._encoder.encode(frame, item, tracks)
        except (RuntimeError, ValueError):
            # 模型故障不能导致单镜业务退出，也不能退回缺乏外观证据的宽松匹配。
            self._counts["inference_errors"] += 1
            self._encoder = None
            return
        if vector is not None:
            self._counts["samples"] += 1
            span.samples.append((span.last, vector))

    def _observe(self, side: int, at: float, tracks: Sequence[Track], frame: bytes | None) -> None:
        """出口用最后可见时刻，入口用首次可见时刻。短遮挡保留，超时目标截断。"""
        active = self._active[side]
        for key, span in list(active.items()):
            if at - span.last > _LOSS + 1e-6:
                if span.in_gate:
                    if side == 0:
                        self._points.append(_Endpoint(True, span.last, span.outside_seen, span.vector()))
                    elif not span.outside_seen:
                        self._points.append(_Endpoint(False, span.first, False, None))
                del active[key]
        x1, y1, x2, y2 = self.route.gates[side]
        for item in tracks:
            if item.local_id < 0 or item.score < .5:
                continue
            x, y = item.foot
            inside = x1 <= x <= x2 and y1 <= y <= y2
            span = active.setdefault(item.local_id, _Span(at, at))
            span.last = at
            if side == 0:
                if inside:
                    self._sample(span, item, tracks, frame)
                else:
                    span.samples.clear()
                    span.outside_seen = True
            elif not span.outside_seen:
                if at - span.first <= _ENTRY and (inside or span.in_gate):
                    self._sample(span, item, tracks, frame)
                if not inside or at - span.first > _ENTRY:
                    if span.in_gate:
                        directed = not inside and at - span.first <= _ENTRY
                        self._points.append(_Endpoint(False, span.first, directed, span.vector()))
                    span.samples.clear()
                    span.outside_seen = True
            span.in_gate = inside

    def _window(self, point: _Endpoint) -> tuple[float, float]:
        """将出发投影为可能抵达的闭区间，抵达为点；包含误差边界以便排除歧义。"""
        if point.departure:
            return (point.at + self.route.travel[0] - self.route.error,
                    point.at + self.route.travel[1] + self.route.error)
        return point.at, point.at

    def _settle(self, watermark: float) -> None:
        """相交的通行时间窗整体等待，避免一侧先结算后同分候选被错误递补。"""
        # 只将有共同抵达候选的出口并到同一集合。否则连续客流会让旧窗永远等不到空隙。
        windows = [self._window(p) for p in self._points]
        remaining = set(range(len(windows)))
        pending: list[_Endpoint] = []
        while remaining:
            group = [remaining.pop()]
            for i in group:
                left, right = windows[i]
                linked = [j for j in remaining if self._points[i].departure != self._points[j].departure
                          and windows[j][0] <= right and windows[j][1] >= left]
                remaining.difference_update(linked)
                group.extend(linked)
            # 未来出发端的时钟误差可能将抵达区间向前扩展，入口还需移动确认。
            if watermark <= max(windows[i][1] for i in group) + max(_ENTRY, self.route.error) + _LOSS:
                pending.extend(self._points[i] for i in group)
                continue
            exits = [self._points[i] for i in group if self._points[i].departure]
            entries = [self._points[i] for i in group if not self._points[i].departure]
            accepted, conflicts = _resolve(self.route, exits, entries, self._review)
            self._counts["accepted"] += accepted
            self._counts["unknown"] += len(exits) - accepted
            self._counts["ambiguous"] += conflicts
            self._counts["arrivals_only"] += len(entries) - accepted
        self._points = pending

    def update(self, channel: str, epoch: str, at: float, tracks: Sequence[Track],
               frame: bytes | None = None, *, degraded: bool = False) -> None:
        """处理一帧已确认轨迹，at 是未校正 UTC 秒；外部断流、撤权或停机还需主动 reset。"""
        if channel not in self.route.channels:
            return
        if degraded or not epoch or not isfinite(at) or len(tracks) > _LIMIT:
            self._counts["degraded"] += 1
            self.reset()
            return
        side = self.route.channels.index(channel)
        stamp = at + self.route.offset[side]
        previous = self._clocks.get(side)
        if previous == (epoch, stamp):
            return
        if previous and (epoch != previous[0] or not 0 < stamp - previous[1] <= 1.5):
            self.reset()
        self._clocks[side] = (epoch, stamp)
        self._requests = 0
        self._observe(side, stamp, tracks, frame)
        now = max(t for _, t in self._clocks.values())
        if (len(self._points) > _LIMIT or len(self._active[side]) > _LIMIT
                or any(now - p.at > _TTL for p in self._points)
                or any(now - t > _TTL for _, t in self._clocks.values())):
            self._counts["degraded"] += 1
            self.reset()
        elif len(self._clocks) == 2 and self._points:
            self._settle(min(t for _, t in self._clocks.values()))
