"""单镜客流事件。仅处理成功分析的连续观测，调用方在流或规则切换时显式截断。"""

from collections.abc import Callable
from dataclasses import dataclass, field
from math import isfinite
from typing import Literal, TypedDict

from .geometry import (
    contains,
    crossing,
    position,
    side,
    validate_door,
    validate_polygon,
)
from .heat import HeatGrid
from .types import Door, Event, Point, Track, Zone

_TIME_EPS = 1e-6  # UTC 浮点秒在百毫秒防抖边界的舍入容差。
_MARGIN = 0.005  # 区域边缘缓冲带，约为当前画幅的 2 个像素。

type EvidenceReason = Literal["observed", "missing", "expired", "reset", "position_unverified"]


class EventEvidence(TypedDict):
    """独立核查的临时关联侧带，不参与事件判断，也不交给经营仓储。"""

    trackId: int  # 与核查预览一致的段内编号。
    observedAt: float  # 支持该事件的最后一帧业务 UTC。
    triggeredAt: float  # 确认、缺测或截断触发时刻。
    reason: EvidenceReason  # 区分实测确认与片段结算原因。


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

    def observe(self, door: Door, p: Point, last: float, at: float, confirm: float) -> list[Event]:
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
                    events.append(Event(door.key, "uncertain", when))
                else:
                    self.crossed = when
        self.last_point = p
        if here:
            self.previous_side, self.contact = here, None
        inside = contains(door.inside, p)
        confirmed = here if inside or contains(door.outside, p) else 0
        if self.stable.change(confirmed, at, confirm) and self.crossed is not None:
            events.append(Event(door.key, "in" if inside else "out", self.crossed))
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
            return [Event(key, "both" if self.entered is None else "right", last)]
        return []

    def observe(self, key: str, here: int, last: float, at: float, confirm: float,
                resumed: bool) -> list[Event]:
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
                self.stable, self.entered, self.missing_seconds = _Stable(), None, 0.

        before = self.stable.current
        if self.stable.change(here, at, confirm) and before:
            event_at = self.stable.since
            if here == 1:
                self.entered = event_at
                self.missing_seconds = 0.
                events.append(Event(key, "enter", event_at))
            elif self.entered is None:
                events.append(Event(key, "left", event_at))
            else:
                events.append(Event(key, "dwell", event_at,
                                    max(0., event_at - self.entered - self.missing_seconds)))
                self.entered = None
                self.missing_seconds = 0.
        return events


@dataclass(slots=True)
class _Person:
    """仅在内存保留末次观测及必要状态，缺席后至多保留一个短遮挡窗口。"""

    last: float
    visible_since: float | None
    gate: _Passage = field(default_factory=_Passage)
    visits: dict[str, _Visit] = field(default_factory=dict)
    position_last: float | None = None
    position_active: bool = False

    def lose_position(self, door: Door | None) -> list[Event]:
        """停止空间连续性，短期保留停留会话，不跨未知位置补穿线。"""
        events = []
        if door and self.gate.crossed is not None:
            events.append(Event(door.key, "uncertain", self.gate.crossed))
        self.gate = _Passage()
        self.position_active = False
        return events

    def disappear(self, view: str, door: Door | None, *, cut: bool) -> list[Event]:
        """首次消失即结算可见秒数，禁止跨过漏检或断流推断过门。"""
        if self.visible_since is None:
            return []
        events = [Event(view, "visible", self.last, self.last - self.visible_since)]
        if cut:
            events.append(Event(view, "right", self.last))
        events.extend(self.lose_position(door))
        self.visible_since = None
        return events

    def truncate(self) -> list[Event]:
        """在离开容忍窗口或全路重置时结算未完成的区域停留。"""
        last = self.position_last if self.position_last is not None else self.last
        return [event for key, visit in self.visits.items() for event in visit.cut(key, last)]


class Rules:
    """单通道、单采集代次的门线、默认视野和标定区规则，共用一次跟踪输出。"""

    def __init__(self, view: str, door: Door | None, zones: tuple[Zone, ...], *,
                 confirm: float = 0.1, grace: float = 1.0, heat: HeatGrid | None = None,
                 audit: Callable[[Event, EventEvidence], None] | None = None) -> None:
        """核验几何和独立的统计键。确认时间和遮挡窗口均以秒计。"""
        keys = [view, *(zone.key for zone in zones)]
        if door is not None:
            validate_door(door)
            keys.append(door.key)
        for zone in zones:
            validate_polygon(zone.polygon)
        if not all(keys) or len(keys) != len(set(keys)):
            raise ValueError("视野、门和区域标识必须非空且唯一")
        if not all(isfinite(value) and value >= 0 for value in (confirm, grace)):
            raise ValueError("确认时间和遮挡容忍时间必须为有限非负秒数")
        self.view, self.door, self.zones = view, door, zones
        self.confirm, self.grace = confirm, grace
        self.heat = heat
        self._audit = audit
        self._people: dict[int, _Person] = {}
        self._last: float | None = None
        self.spatial_complete = False

    def _record(self, events: list[Event], identity: int, observed: float, triggered: float,
                reason: EvidenceReason) -> list[Event]:
        """向显式离线核查旁路交付关联，原事件列表不增删、不改写。

        :param events: 本次规则已经确定的匿名事件。
        :param identity: 产生事件的临时轨迹编号。
        :param observed: 支持此片段的实测帧业务时刻。
        :param triggered: 本次确认或截断的触发时刻。
        :param reason: 本次状态变化的原因。
        :returns: 原样交给正式聚合的匿名事件。
        """
        if self._audit is not None:
            for event in events:
                self._audit(event, {"trackId": identity + 1, "observedAt": observed,
                                    "triggeredAt": triggered, "reason": reason})
        return events

    def gap(self, at: float) -> list[Event]:
        """暂停事实计量，保留有界待恢复会话；缺测不是成功的零人观测。"""
        if not isfinite(at) or self._last is not None and at < self._last:
            return []
        events: list[Event] = []
        for key, person in list(self._people.items()):
            events.extend(self._record(person.disappear(self.view, self.door, cut=False),
                                       key, person.last, at, "missing"))
            events.extend(self._record(person.lose_position(self.door), key, person.last, at, "missing"))
            if at - person.last > self.grace + _TIME_EPS:
                events.extend(self._record(person.truncate(), key, person.last, at, "expired"))
                del self._people[key]
        self.spatial_complete = False
        if self.heat is not None:
            self.heat.observe(at, [])
        return events

    def update(self, at: float, tracks: list[Track]) -> tuple[dict[str, int], list[Event]]:
        """成功分析一帧，返回当前可信在场人数和已确认的匿名事件。低分框仅在跟踪器参与关联。"""
        if not isfinite(at) or self._last is not None and at <= self._last:
            return {}, []
        visible = [t for t in tracks if t.countable]
        seen = {t.local_id for t in visible}
        if len(visible) != len(seen):
            raise ValueError("同帧重复轨迹")
        self._last = at
        counts = {zone.key: 0 for zone in self.zones}
        counts[self.view] = len(visible)
        events: list[Event] = []

        for key, person in list(self._people.items()):
            if key not in seen:
                events.extend(self._record(person.disappear(self.view, self.door, cut=False),
                                           key, person.last, at, "missing"))
            if person.visible_since is None and at - person.last > self.grace + _TIME_EPS:
                events.extend(self._record(person.truncate(), key, person.last, at, "expired"))
                del self._people[key]

        incomplete = (any(t.previewable and not t.countable for t in tracks)
                      or any(p.visible_since is None and key not in seen for key, p in self._people.items()))
        self.spatial_complete = not incomplete and all(t.spatial_valid for t in visible)
        if incomplete:
            counts.pop(self.view)
        if not self.spatial_complete:
            for zone in self.zones:
                counts.pop(zone.key)
        if self.heat is not None:
            self.heat.observe(at, visible if self.spatial_complete else [])

        for track in visible:
            if track.local_id not in self._people:
                self._people[track.local_id] = _Person(at, at)
            person = self._people[track.local_id]
            if person.visible_since is None:
                person.visible_since = at
            if not track.spatial_valid:
                events.extend(self._record(person.lose_position(self.door), track.local_id, at, at,
                                           "position_unverified"))
                if (person.position_last is not None
                        and at - person.position_last > self.grace + _TIME_EPS):
                    events.extend(self._record(person.truncate(), track.local_id, person.last, at, "expired"))
                    person.visits.clear()
                    person.position_last = None
                person.last = at
                continue
            resumed = person.position_last is not None and not person.position_active
            last = person.position_last if person.position_last is not None else at
            if resumed and at - last > self.grace + _TIME_EPS:
                events.extend(self._record(person.truncate(), track.local_id, person.last, at, "expired"))
                person.visits.clear()
                resumed = False
            p = track.foot
            if self.door:
                events.extend(self._record(person.gate.observe(self.door, p, last, at, self.confirm),
                                           track.local_id, at, at, "observed"))
            for zone in self.zones:
                if zone.key not in person.visits:
                    person.visits[zone.key] = _Visit()
                visit = person.visits[zone.key]
                here = position(zone.polygon, p, _MARGIN)
                events.extend(self._record(visit.observe(zone.key, here, last, at, self.confirm, resumed),
                                           track.local_id, at, at, "observed"))
                # 实时人数基于本帧可靠足点，边缘缓冲带沿用已确认侧别。
                if zone.key in counts:
                    counts[zone.key] += int((here or visit.stable.current) == 1)
            person.last = at
            person.position_last, person.position_active = at, True
        return counts, events

    def open_counts(self) -> dict[str, int]:
        """返回断电恢复时需截断的匿名片段数，不保留轨迹标识。"""
        counts = {zone.key: 0 for zone in self.zones}
        counts[self.view] = 0
        for person in self._people.values():
            counts[self.view] += int(person.visible_since is not None)
            for key, visit in person.visits.items():
                counts[key] += int(visit.stable.current == 1)
        return counts

    def reset(self) -> list[Event]:
        """断流、代次变更或重启前截断所有片段，新的第一帧只重新建立状态。"""
        events: list[Event] = []
        for key, person in self._people.items():
            added: list[Event] = []
            if person.visible_since is None:
                added.append(Event(self.view, "right", person.last))
            added.extend(person.disappear(self.view, self.door, cut=True))
            added.extend(person.truncate())
            events.extend(self._record(added, key, person.last, person.last, "reset"))
        self._people.clear()
        self._last = None
        self.spatial_complete = False
        return events
