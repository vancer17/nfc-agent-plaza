"""门线穿越只使用连续的可信实测，短时续显和区域计时均不参与方向判定。"""

from dataclasses import dataclass, field

from .contracts import Door, Event, Point, Track
from .geometry import contains, crossing, side

_TIME_EPS = 1e-6  # 源时间转为浮点秒后的防抖容差。
_CONFIRM = 0.1  # 确认侧别至少两次实测，且相隔至少一百毫秒。


@dataclass(slots=True)
class _Stable:
    """同侧至少两个真实观测且跨度达标后，才允许改变已确认的侧别。"""

    current: int = 0
    pending: int = 0
    since: float = 0.0

    def change(self, value: int, at: float, confirm: float) -> bool:
        """零表示观测不确定，取消待确认状态，同时保留最近一次已确认的位置。"""
        if not value or value == self.current:
            self.pending = 0
        elif self.pending != value:
            self.pending, self.since = value, at
        elif at - self.since + _TIME_EPS >= confirm:
            self.current, self.pending = value, 0
            return True
        return False


@dataclass(slots=True)
class _Passage:
    """每个可见目标各自保存门线两侧的确认状态和未结算的实际交点。"""

    stable: _Stable = field(default_factory=_Stable)
    last_point: Point | None = None
    previous_side: int = 0
    contact: float | None = None
    crossed: float | None = None

    def observe(
        self, door: Door, p: Point, last: float, at: float, confirm: float
    ) -> list[Event]:
        """以相邻观测插值过门时刻，抵达对侧确认区后才回填方向事件。"""
        here = side(*door.line, p)
        events: list[Event] = []
        if self.last_point is not None:
            fraction = crossing(door.line, self.last_point, p)
            if here == 0:
                # 停在同一交点保留首次触线时刻；沿线滑动则无法确定唯一交点。
                if fraction is not None:
                    self.contact = at
                elif self.last_point != p:
                    self.contact = None
            elif self.previous_side and here != self.previous_side:
                when = self.contact
                if side(*door.line, self.last_point) and fraction is not None:
                    when = last + fraction * (at - last)
                if here == self.stable.current:
                    self.crossed = None  # 短暂越线后退回。
                elif when is not None and not self.stable.current:
                    events.append(Event("door", "uncertain", when))
                else:
                    self.crossed = when
        self.last_point = p
        if here:
            self.previous_side, self.contact = here, None
        inside = contains(door.inside, p)
        confirmed = here if inside or contains(door.outside, p) else 0
        if self.stable.change(confirmed, at, confirm) and self.crossed is not None:
            events.append(Event("door", "in" if inside else "out", self.crossed))
            self.crossed = None
        return events


class Gate:
    """只保留前一帧连续可见的过线轨迹。"""

    def __init__(self, door: Door | None) -> None:
        self.door = door
        self._people: dict[int, _Passage] = {}
        self._last = 0.0

    def update(self, at: float, visible: list[Track], *, gap: bool) -> list[Event]:
        if not self.door:
            return []
        events = []
        seen = {t.local_id for t in visible}
        if len(seen) != len(visible):
            raise ValueError("同帧出现重复轨迹")
        for key, gate in list(self._people.items()):
            if gap or key not in seen:
                if gate.crossed is not None:
                    events.append(Event("door", "uncertain", gate.crossed))
                del self._people[key]
        for track in visible:
            gate = self._people.setdefault(track.local_id, _Passage())
            events.extend(gate.observe(self.door, track.foot, self._last, at, _CONFIRM))
        self._last = at
        return events

    def close(self) -> list[Event]:
        return self.update(self._last, [], gap=True)
