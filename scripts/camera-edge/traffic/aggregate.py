"""每通道在单独的 UTC 计划时间轴上累计人数和质量。只在相邻有效观测之间积分。"""

import json
import math
from collections import Counter
from typing import TextIO

from .config import Channel
from .heat import HeatGrid
from .live import LiveHeat
from .rules import EventEvidence, Rules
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
        self.rules = Rules(channel.view, channel.door, channel.zones,
                           grace=channel.visit_memory_seconds, heat=self.heat,
                           audit=self._record_evidence if audit is not None else None)
        # 长期计划初次接入从实际启用时刻计起，避免为尚未安装的时段回填多年缺口。
        # 已有断点则从上次提交后的首秒补缺，不把停机当作有效空场。
        first = max(start, live.start) if end is None and live is not None else start
        last, self.cursor = store.resume(channel.key) or (first - 1, "")
        self.second = max(start, last + 1)
        self.previous: float | None = None
        self.counts: dict[str, int] = {}
        self.known_keys: set[str] = set()
        self.spatial_ready = False
        self._gaps: list[float] = []
        self._accepted_at: float | None = None
        self._confirmed_ids: set[int] = set()
        self._clear()

    def _clear(self) -> None:
        """每个计划秒的质量和累计值互相独立。"""
        self.quality: Counter[str] = Counter()
        self.observations: list[tuple[float, list[Track]]] = []
        self.closed = False
        self._hard_cuts: set[int] = set()
        self.people: dict[str, float] = {}
        self.peak: dict[str, int] = {}
        self.seconds = 0.
        self.valid_by_key = dict.fromkeys(self.channel.kinds, 0.)
        self.heat_seconds = 0.
        self._event_evidence: dict[int, EventEvidence] = {}

    def _record_evidence(self, event: Event, evidence: EventEvidence) -> None:
        """仅为显式离线审计保留当前提交秒的事件侧带，不进入 Store.write。

        :param event: 即将累计的同一匿名事件对象。
        :param evidence: 临时轨迹与支持帧的关联。
        """
        self._event_evidence[id(event)] = evidence

    def cut(self) -> None:
        """在无法保证连续时截断片段，不补算进出或空窗中的停留。"""
        self.closed = True
        self._hard_cuts.add(len(self.observations))

    def _reset(self) -> list[Event]:
        """在缓冲序列的硬边界清除人物、空间及积分锚点，不丢失本秒已累计量。"""
        events = self.rules.reset()
        self.previous = None
        self.counts.clear()
        self.known_keys.clear()
        self.spatial_ready = False
        self._confirmed_ids.clear()
        if self.heat is not None:
            self.heat.observe(0., [])
        return events

    def gap(self, at: float) -> None:
        """记录缺测首末边界，实测之间的重复通知不增加缺口或伪报无效帧。

        :param at: 缺测业务时刻；首点阻断积分，末点推进会话到期。
        """
        if not math.isfinite(at):
            self.quality["clock"] += 1
            return
        if at < self.second or self._accepted_at is not None and at < self._accepted_at:
            return
        if not self._gaps or at != self._gaps[-1]:
            # 相等边界先于同刻实测消费；只有严格位于最近实测之后的两点才能合并。
            # 每个实测间隔至多两点，内存界限由 observe 的单秒实测上限派生。
            if len(self._gaps) >= 2 and (self._accepted_at is None or self._gaps[-2] > self._accepted_at):
                self._gaps[-1] = max(self._gaps[-1], at)
            else:
                self._gaps.append(at)

    def _suspend(self, at: float) -> list[Event]:
        """缺测不延长最后人数、脚点或门线，保留期限由业务记忆单独控制。"""
        events = self.rules.gap(at)
        self.previous = None
        self.counts.clear()
        self.known_keys.clear()
        self.spatial_ready = False
        self._confirmed_ids.clear()
        return events

    def _take_gaps(self, until: float) -> list[Event]:
        """在缓冲观测之前消费对应缺测边界，防止跨缺口积分。"""
        ready = [at for at in self._gaps if at <= until]
        self._gaps = [at for at in self._gaps if at > until]
        return [event for at in ready for event in self._suspend(at)]

    def accepts(self, at: float) -> bool:
        """允许未结算秒和之后的观测，限时计划不能越过截止点。"""
        return math.isfinite(at) and self.second <= at and (self.end is None or at < self.end)

    def _integrate(self, until: float, *, countable: bool = True, spatial: bool = True) -> None:
        """按左端人数积分，最晚算到本秒结束，跨秒余量由下一秒接收。"""
        if self.previous is None:
            return
        elapsed = until - max(self.previous, self.second)
        if elapsed <= 0:
            return
        self.seconds += elapsed
        known = self.known_keys if countable else set()
        if not spatial:
            known = known.intersection({self.channel.view})
        for key in known:
            self.valid_by_key[key] += elapsed
        if self.heat is not None and self.spatial_ready and countable and spatial:
            self.heat.integrate(elapsed)
            self.heat_seconds += elapsed
        for key, count in self.counts.items():
            if key not in known:
                continue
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
            for index, (at, tracks) in enumerate(self.observations):
                if index in self._hard_cuts:
                    events.extend(self._reset())
                events.extend(self._take_gaps(at))
                current_ids = {track.local_id for track in tracks if track.countable}
                countable = (self._confirmed_ids <= current_ids
                             and not any(t.previewable and not t.countable for t in tracks))
                spatial = all(track.spatial_valid for track in tracks if track.countable)
                self._integrate(at, countable=countable, spatial=spatial)
                self.counts, confirmed = self.rules.update(at, tracks)
                events.extend(confirmed)
                self.spatial_ready = bool(self.channel.position_regions) and self.rules.spatial_complete
                if not self.spatial_ready:
                    self.counts = {key: count for key, count in self.counts.items() if key == self.channel.view}
                self.known_keys = set(self.counts)
                if self.spatial_ready and self.channel.door:
                    self.known_keys.add(self.channel.door.key)
                for key, count in self.counts.items():
                    self.peak[key] = max(count, self.peak.get(key, 0))
                self.previous = at
                self._confirmed_ids = current_ids
            events.extend(self._take_gaps(until))
            if not self.closed:
                self._integrate(min(until, self.second + 1))
        elif not self.closed:
            events.extend(self._suspend(until))
            self._gaps = [at for at in self._gaps if at > until]
        if self.closed or not valid and self._hard_cuts:
            events.extend(self._reset())
            self._gaps.clear()
        seconds = min(1., self.seconds) if valid else 0.
        heat = self.heat.finish_second(reset=self.closed or not valid) if self.heat is not None else None
        # 离线对账仍可写入独立的五分钟热度表，实时路径只在客流事务成功后更新内存。
        committed = self.store.write(
            self.channel.key, self.channel.version, self.second, self.cursor, self.channel.kinds,
            valid=seconds, supplied=supplied, person_seconds=self.people, peak=self.peak,
            quality=dict(q), events=events, opened=self.rules.open_counts(), heat=None if self.live else heat,
            valid_by_key={key: min(seconds, amount) for key, amount in self.valid_by_key.items()},
            heat_valid=min(seconds, self.heat_seconds))
        if self.live and committed and heat is not None:
            self.live.commit(self.channel, self.cursor.partition(".")[0], self.second,
                             min(seconds, self.heat_seconds), heat)
        if self.audit is not None:
            self._audit(seconds, events)
        self._clear()
        return valid

    def _audit(self, seconds: float, events: list[Event]) -> None:
        """仅显式请求的离线验收写出逐秒匿名计量与事件，不含轨迹号或框。"""
        if self.audit is None:
            return
        for key, kind in self.channel.kinds.items():
            item_valid = min(seconds, self.valid_by_key[key])
            row: dict[str, object] = {"key": key, "kind": "sample", "at": self.second, "valid": item_valid}
            if kind != "door" and item_valid:
                row["count"] = self.people.get(key, 0.) / item_valid
            print(json.dumps(row), file=self.audit)
        for event in events:
            row = {"key": event.key, "kind": event.kind, "at": event.at, "seconds": event.seconds}
            evidence = self._event_evidence.get(id(event))
            if evidence is not None:
                row["evidence"] = dict(evidence)
            print(json.dumps(row), file=self.audit)

    def advance(self, at: float, *, contiguous: bool = False) -> bool:
        """推进到本次观测所在秒。无观测也能结算缺口，严禁外推最后人数。"""
        target = math.floor(at)
        if self.end is not None:
            target = min(target, self.end)
        if target <= self.second:
            return True
        if not contiguous or target > self.second + 1:
            self.gap(at)
        valid = self._commit(at)
        self.second += 1
        if target > self.second:
            # 在有限业务记忆内逐秒保存缺测与待恢复状态，避免批量补缺提前截断它。
            while target > self.second and any(self.rules.open_counts().values()):
                self._commit(self.second + 1.)
                self.second += 1
            self.store.gap(self.channel.key, self.channel.version, self.second,
                           target, self.cursor, self.channel.kinds)
            self.second = target
            return False
        return valid

    def observe(self, at: float, tracks: list[Track]) -> None:
        """仅暂存成功的确认结果。超过合理帧率时整秒作废，内存占用有界。"""
        if (not math.isfinite(at) or not self.accepts(at)
                or self._accepted_at is not None and at <= self._accepted_at):
            self.quality["clock"] += 1
            return
        if len(self.observations) >= self.channel.fps * 2:
            self.quality["invalid"] += 1
            return
        self.observations.append((at, tracks))
        self.closed = False
        self._accepted_at = at
        self.quality["frames"] += 1
