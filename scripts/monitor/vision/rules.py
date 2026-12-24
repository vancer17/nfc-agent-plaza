"""单镜过线和区域停留。只使用实测足点，断流、遮挡时不跨越缺口推断过门或计时。"""

from dataclasses import dataclass, field

from .contracts import Door, Event, Point, Polygon, Track
from .geometry import contains, crossing, position, side

_TIME_EPS = 1e-6  # 源时间转为浮点秒后的防抖容差。
_MARGIN = 0.005  # 画面归一化的区域边缘缓冲。
_CONFIRM = 0.1  # 确认侧别至少两次实测，且相隔至少一百毫秒。
_MEMORY = 1.0  # 缺失超过一秒后，未闭合的区域访问直接截断。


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


@dataclass(slots=True)
class _Visit:
    """一个区域的一次停留，处于区内且 entered 为空说明首次可见时已在区内。"""

    stable: _Stable = field(default_factory=_Stable)
    entered: float | None = None
    missing_seconds: float = 0.0

    def cut(self, key: str, last: float) -> list[Event]:
        """截断未闭合的区内片段，两个端点都缺失时只计一次。"""
        if self.stable.current == 1:
            return [Event(key, "cut", last)]
        return []

    def observe(
        self, key: str, here: int, last: float, at: float, confirm: float, resumed: bool
    ) -> list[Event]:
        """分开处理恢复、进入和离开，起止时间用首次可信观测所在时刻。"""
        events: list[Event] = []
        if resumed:
            self.stable.pending = 0
            if here == self.stable.current == 1:
                # 只保留会话对应关系；未观测区间不计入完成停留时长。
                self.missing_seconds += at - last
            elif not here or here != self.stable.current:
                # 遮挡跨越边界时无法得知进出时刻，禁止补出一次完整的停留。
                events.extend(self.cut(key, last))
                self.stable, self.entered, self.missing_seconds = _Stable(), None, 0.0

        before = self.stable.current
        if self.stable.change(here, at, confirm) and before:
            event_at = self.stable.since
            if here == 1:
                self.entered = event_at
                self.missing_seconds = 0.0
                events.append(Event(key, "enter", event_at))
            elif self.entered is None:
                events.append(Event(key, "cut", event_at))
            else:
                events.append(
                    Event(
                        key,
                        "dwell",
                        event_at,
                        max(0.0, event_at - self.entered - self.missing_seconds),
                    )
                )
                self.entered = None
                self.missing_seconds = 0.0
        return events


@dataclass(slots=True)
class _Person:
    """单次跟踪段的门线位置和待完成访问，只在允许的短遮挡时间内保留。"""

    last: float
    gate: _Passage = field(default_factory=_Passage)
    visits: dict[str, _Visit] = field(default_factory=dict)
    missing: bool = False

    def interrupt(self) -> list[Event]:
        """丢失时清掉过门状态，已越过门线但没有对侧确认的片段单列。"""
        events = (
            []
            if self.gate.crossed is None
            else [Event("door", "uncertain", self.gate.crossed)]
        )
        self.gate = _Passage()
        self.missing = True
        return events

    def truncate(self) -> list[Event]:
        """截断全部未闭合的停留，不用最后可见时间冒充离开时刻。"""
        return [
            event
            for key, visit in self.visits.items()
            for event in visit.cut(key, self.last)
        ]


class Rules:
    """从同一组强观测推导门线方向、每个区域的当前人数及停留。"""

    def __init__(self, door: Door | None, zones: dict[str, Polygon]) -> None:
        """绑定一版已校验的机位标定，规则变更时重新创建实例。"""
        self.door = door
        self.zones = zones
        self._people: dict[int, _Person] = {}

    def update(
        self, at: float, visible: list[Track], *, gap: bool
    ) -> tuple[dict[str, int], list[Event]]:
        """更新本帧足点；采样中断或弱观测时保留短期区域会话，停止计算穿线。"""
        seen = {t.local_id for t in visible}
        if len(visible) != len(seen):
            raise ValueError("同帧出现重复轨迹")
        counts = dict.fromkeys(self.zones, 0)
        events: list[Event] = []
        for key, person in list(self._people.items()):
            if (gap or key not in seen) and not person.missing:
                events.extend(person.interrupt())
            if person.missing and at - person.last > _MEMORY + _TIME_EPS:
                events.extend(person.truncate())
                del self._people[key]

        for track in visible:
            if track.local_id not in self._people:
                self._people[track.local_id] = _Person(at)
            person = self._people[track.local_id]
            foot = track.foot
            if self.door:
                events.extend(
                    person.gate.observe(self.door, foot, person.last, at, _CONFIRM)
                )
            for key, polygon in self.zones.items():
                if key not in person.visits:
                    person.visits[key] = _Visit()
                visit = person.visits[key]
                here = position(polygon, foot, _MARGIN)
                events.extend(
                    visit.observe(key, here, person.last, at, _CONFIRM, person.missing)
                )
                counts[key] += int((here or visit.stable.current) == 1)
            person.last, person.missing = at, False
        return counts, events

    def close(self) -> list[Event]:
        """断流或修订改变时截断所有尚未完成的事件并丢弃临时编号。"""
        events = []
        for person in self._people.values():
            events.extend(person.interrupt())
            events.extend(person.truncate())
        self._people.clear()
        return events
