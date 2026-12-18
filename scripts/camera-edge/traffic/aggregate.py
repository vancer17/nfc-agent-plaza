"""每通道在单独的 UTC 计划时间轴上累计人数和质量。只在相邻有效观测之间积分。"""

import json
import math
from collections import Counter
from typing import TextIO

from .config import Channel
from .heat import HeatGrid
from .live import LiveHeat
from .rules import Rules
from .store import Store
from .types import Event, Track


class Meter:
    """先结算当前计划秒，再提交持久游标。停机空窗按整桶补齐。"""

    def __init__(self, channel: Channel, store: Store, start: int, end: int | None, audit: TextIO | None,
                 *, live: LiveHeat | None = None) -> None:
        """从事务提交点恢复时间轴；个人运动状态不会跨重启恢复。"""
        self.channel, self.store, self.end, self.audit = channel, store, end, audit
        self.live = live
        store.bind(channel.key, channel.revision, channel.fingerprint, start)
        default = store.label(channel.key)
        self.label = channel.label or default
        self.heat = HeatGrid(channel.heat_masks) if channel.heatmap else None
        self.rules = Rules(channel.view, channel.door, channel.zones, heat=self.heat)
        # 长期计划初次接入从实际启用时刻计起，避免为尚未安装的时段回填多年缺口。
        # 已有断点则从上次提交后的首秒补缺，不把停机当作有效空场。
        first = max(start, live.start) if end is None and live is not None else start
        last, self.cursor = store.resume(channel.key) or (first - 1, "")
        self.second = max(start, last + 1)
        self.previous: float | None = None
        self.counts: dict[str, int] = {}
        self._clear()

    def _clear(self) -> None:
        """每个计划秒的质量和累计值互相独立。"""
        self.quality: Counter[str] = Counter()
        self.observations: list[tuple[float, list[Track]]] = []
        self.closed = False
        self.people: dict[str, float] = {}
        self.peak: dict[str, int] = {}
        self.seconds = 0.

    def cut(self) -> None:
        """在无法保证连续时截断片段，不补算进出或空窗中的停留。"""
        self.closed = True

    def accepts(self, at: float) -> bool:
        """允许未结算秒和之后的观测，限时计划不能越过截止点。"""
        return math.isfinite(at) and self.second <= at and (self.end is None or at < self.end)

    def _integrate(self, until: float) -> None:
        """按左端人数积分，最晚算到本秒结束，跨秒余量由下一秒接收。"""
        if self.previous is None:
            return
        elapsed = until - max(self.previous, self.second)
        if elapsed <= 0:
            return
        self.seconds += elapsed
        if self.heat is not None:
            self.heat.integrate(elapsed)
        for key, count in self.counts.items():
            self.people[key] = self.people.get(key, 0.) + count * elapsed
            self.peak[key] = max(count, self.peak.get(key, 0))

    def _commit(self, until: float) -> bool:
        """同一秒缺测只扣一次，低采样不能靠降低分母变成有效。"""
        q = self.quality
        supplied = q["supplied_frames"] * 5 >= 4 * self.channel.fps and not q["source_degraded"]
        valid = (supplied and not q["degraded"] and q["frames"] * 5 >= 4 * self.channel.fps
                 and not any(q[k] for k in ("late", "clock", "reset", "invalid", "failed", "unavailable")))
        # 暂存至多一个计划秒的框，不留图像。只有本秒满足质量条件才驱动规则，
        # 否则截断在上一秒的真实末点，避免无效秒吞掉上一段可见时长。
        events: list[Event] = []
        if valid:
            for at, tracks in self.observations:
                self._integrate(at)
                self.counts, confirmed = self.rules.update(at, tracks)
                events.extend(confirmed)
                for key, count in self.counts.items():
                    self.peak[key] = max(count, self.peak.get(key, 0))
                self.previous = at
            if not self.closed:
                self._integrate(min(until, self.second + 1))
        if self.closed or not valid:
            events.extend(self.rules.reset())
            self.previous = None
            self.counts.clear()
        seconds = min(1., self.seconds) if valid else 0.
        heat = self.heat.finish_second(reset=self.closed or not valid) if self.heat is not None else None
        # 离线对账仍可写入独立的五分钟热度表，实时路径只在客流事务成功后更新内存。
        committed = self.store.write(
            self.channel.key, self.channel.version, self.second, self.cursor, self.channel.kinds,
            valid=seconds, supplied=supplied, person_seconds=self.people, peak=self.peak,
            quality=dict(q), events=events, opened=self.rules.open_counts(), heat=None if self.live else heat)
        if self.live and committed and heat is not None:
            self.live.commit(self.channel, self.cursor.partition(".")[0], self.second, seconds, heat)
        if self.audit is not None:
            self._audit(seconds, events)
        self._clear()
        return valid

    def _audit(self, seconds: float, events: list[Event]) -> None:
        """仅显式请求的离线验收写出逐秒匿名计量与事件，不含轨迹号或框。"""
        if self.audit is None:
            return
        for key, kind in self.channel.kinds.items():
            row: dict[str, object] = {"key": key, "kind": "sample", "at": self.second, "valid": seconds}
            if kind != "door" and seconds:
                row["count"] = self.people.get(key, 0.) / seconds
            print(json.dumps(row), file=self.audit)
        for event in events:
            print(json.dumps({"key": event.key, "kind": event.kind, "at": event.at, "seconds": event.seconds}),
                  file=self.audit)

    def advance(self, at: float, *, contiguous: bool = False) -> bool:
        """推进到本次观测所在秒。无观测也能结算缺口，严禁外推最后人数。"""
        target = math.floor(at)
        if self.end is not None:
            target = min(target, self.end)
        if target <= self.second:
            return True
        if not contiguous or target > self.second + 1:
            self.cut()
        valid = self._commit(at)
        self.second += 1
        if target > self.second:
            self.store.gap(self.channel.key, self.channel.version, self.second,
                           target, self.cursor, self.channel.kinds)
            self.second = target
            return False
        return valid

    def observe(self, at: float, tracks: list[Track]) -> None:
        """仅暂存成功的确认结果。超过合理帧率时整秒作废，内存占用有界。"""
        if len(self.observations) >= self.channel.fps * 2:
            self.quality["invalid"] += 1
            return
        self.observations.append((at, tracks))
        self.quality["frames"] += 1
