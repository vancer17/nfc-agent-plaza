"""按源时间确认每个匿名会话在各多边形内的访问。每次访问只有一次开启和一次结算。"""

from dataclasses import dataclass, field
from math import hypot

from .contracts import Event, Point, Polygon, Track
from .geometry import position
from .sessions import nested_boxes

_EPS = 1e-6
# 中性带不能触发进出。正常移动和边缘徘徊按秒确认，明确穿越可提前确认。
_ENTER_SECONDS = 0.45
_EXIT_SECONDS = 0.6
_MAX_ABSENCE = 2.0


def _size(t: Track) -> Point:
    x, y, r, b = t.xyxy
    return r - x, b - y


def _distance(a: Track, b: Track) -> float:
    """按框自身宽高归一化足点位移，远近人物使用相同的判定。"""
    w, h = _size(a)
    u, v = _size(b)
    x, y = a.foot
    dx, dy = b.foot
    return hypot((x - dx) / max(w, u), (y - dy) / max(h, v))


def _progressing(before: Track, crossing: Track, now: Track) -> bool:
    """只有越界前后两段都沿近似相同方向移动才提前确认，排除跳一次就停的框。"""
    w, h = _size(before)
    x, y = before.foot
    u, v = crossing.foot
    r, b = now.foot
    dx, dy = (u - x) / w, (v - y) / h
    ex, ey = (r - u) / w, (b - v) / h
    first, next_step = hypot(dx, dy), hypot(ex, ey)
    return (
        first >= 0.05
        and next_step >= max(0.05, 0.15 * first)
        and dx * ex + dy * ey >= 0.5 * first * next_step
        and _distance(before, now) >= 0.40
    )


def _consistent(a: Track, b: Track) -> bool:
    """只在两次实测的位置与尺度相容时允许恢复同一段停留。"""
    return _distance(a, b) <= 0.5 and all(
        max(u, v) <= 1.8 * min(u, v) for u, v in zip(_size(a), _size(b), strict=True)
    )


@dataclass(slots=True)
class _Visit:
    """对象仅在本会话本区域内存活，首次出现已在区内的访问只给时长下限。"""

    start: float
    partial: bool
    estimated: float = 0.0

    def current(self, ident: int, until: float) -> dict[str, object]:
        seconds = max(0.0, until - self.start)
        return {
            "trackId": ident,
            "seconds": round(seconds, 3),
            "estimatedSeconds": round(min(seconds, self.estimated), 3),
            "partial": self.partial,
        }


@dataclass(slots=True)
class _Membership:
    """稳定侧别与待确认的越界分开。未确认的离区不关账，再入也不重复计数。"""

    side: int = 0
    anchor: Track | None = None
    pending: tuple[float, Track] | None = None
    visit: _Visit | None = None

    def cut(self, key: str, last: float, events: list[Event]) -> None:
        if self.visit is not None:
            events.append(Event(key, "cut", last))
        self.visit = self.pending = self.anchor = None
        self.side = 0

    def observe(
        self, key: str, at: float, track: Track, here: int, events: list[Event]
    ) -> None:
        if not here or here == self.side:
            self.pending = None
            if here:
                self.anchor = track
            return
        if not self.side:
            # 初始位置无法证明穿越。人在区内也应立即有可见的已观测时长。
            self.side, self.anchor = here, track
            if here == 1:
                self.visit = _Visit(at, partial=True)
            return
        if self.pending is None:
            self.pending = at, track
            return
        when, first = self.pending
        elapsed = at - when
        # 两次同向的明确越界实测才可能加速确认，单次跳框不能产生事件。
        moved = self.anchor is not None and _progressing(self.anchor, first, track)
        wait = 0.1 if moved else (_ENTER_SECONDS if here == 1 else _EXIT_SECONDS)
        if elapsed + _EPS < wait:
            return
        self.side, self.anchor, self.pending = here, track, None
        if here == 1:
            self.visit = _Visit(when, partial=False)
            events.append(Event(key, "enter", when))
        else:
            visit, self.visit = self.visit, None
            if visit is None or visit.partial:
                events.append(Event(key, "cut", when))
            else:
                seconds = max(0.0, when - visit.start)
                events.append(
                    Event(key, "dwell", when, seconds, min(visit.estimated, seconds))
                )


@dataclass(slots=True)
class _Person:
    """仅强观测推进时钟。丢失期间冻结对外时长，等恢复后才判定是否能补计。"""

    last: float
    track: Track
    zones: dict[str, _Membership] = field(default_factory=dict)
    missing: bool = False
    jitter: float = 0.0

    def cut(self, events: list[Event]) -> None:
        for key, state in self.zones.items():
            state.cut(key, self.last, events)

    def observe(
        self,
        at: float,
        t: Track,
        areas: dict[str, tuple[Polygon, float]],
        events: list[Event],
    ) -> None:
        # 同人整身框与局部框切换时，底边不再代表脚点。短时只冻结，超时截断。
        if nested_boxes(self.track, t):
            self.missing = True
            return
        # 足点自身的局部抖动只影响缓冲带宽度，稳定位置不做视频坐标平滑。
        w, h = _size(t)
        if not self.missing:
            self.jitter = 0.8 * self.jitter + 0.2 * min(0.12, _distance(self.track, t))
        margin = min(w, h) * (0.04 + self.jitter * 0.35)
        compatible = self.missing and _consistent(self.track, t)
        for key, (polygon, cap) in areas.items():
            state = self.zones.setdefault(key, _Membership())
            here = position(polygon, t.foot, min(cap, margin))
            if self.missing:
                # 遮挡跨越边界或尺度突变时，不推测进出，更不能将未确认的过渡拼成访问。
                if compatible and here == state.side and state.pending is None:
                    if state.visit:
                        state.visit.estimated += at - self.last
                else:
                    state.cut(key, self.last, events)
            state.observe(key, at, t, here, events)
        self.last, self.track, self.missing = at, t, False


class Visits:
    """区域会话与实时人数共享归属。只在当前帧有显示框时计入当前人数。"""

    def __init__(self, zones: dict[str, Polygon]) -> None:
        self._areas = {}
        for key, polygon in zones.items():
            xs, ys = zip(*polygon, strict=True)
            # 极窄的 ROI 也应保留可判定的内部空间。
            self._areas[key] = (
                polygon,
                0.1 * min(max(xs) - min(xs), max(ys) - min(ys)),
            )
        self._people: dict[int, _Person] = {}
        self.active: dict[str, list[dict[str, object]]] = {key: [] for key in zones}

    def update(
        self, at: float, shown: list[Track], *, gap: bool
    ) -> tuple[dict[str, int], list[Event]]:
        events = self.close() if gap else []
        counts = dict.fromkeys(self._areas, 0)
        self.active = {key: [] for key in counts}
        if not counts:
            return counts, events
        ids = {t.local_id for t in shown}
        if len(ids) != len(shown):
            raise ValueError("同帧重复的匿名会话")
        strong = {t.local_id for t in shown if t.counted}
        for ident, person in list(self._people.items()):
            if at - person.last > _MAX_ABSENCE + _EPS:
                person.cut(events)
                del self._people[ident]
            elif ident not in strong:
                person.missing = True
        for index, t in enumerate(shown):
            ident = t.local_id
            person = self._people.get(ident)
            if t.counted:
                if person is None:
                    person = self._people[ident] = _Person(at, t)
                person.observe(at, t, self._areas, events)
            if not person:
                continue
            for key, state in person.zones.items():
                if state.visit:
                    counts[key] += 1
                    if index < 200:
                        until = (
                            state.pending[0]
                            if state.pending is not None
                            else person.last
                        )
                        self.active[key].append(state.visit.current(ident, until))
        return counts, events

    def retire(self, retired: set[int]) -> list[Event]:
        """冲突、超时或不可信的跨帧跳转，禁止继续使用这个会话的区域状态。"""
        events = []
        for ident in retired:
            if person := self._people.pop(ident, None):
                person.cut(events)
        return events

    def close(self) -> list[Event]:
        """断流、换代及修订切换时截断，重复关闭不会重新结算。"""
        events = []
        for person in self._people.values():
            person.cut(events)
        self._people.clear()
        self.active = {key: [] for key in self._areas}
        return events
