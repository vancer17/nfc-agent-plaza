"""区域人秒、人数时间分布及热力。只写五分钟增量，不存单人信息。"""

import json
import sqlite3
from collections import Counter
from dataclasses import dataclass, field
from math import floor

from .contracts import Event
from .heat import HEIGHT, WIDTH
from .occupancy import Reading

_PERIOD = 300  # 事件按发生时间分到五分钟桶，跨桶停留归到完成时刻。
_OFFSET = 8 * 3600  # 经营统计按北京时间自然日归零。
DAY_SECONDS = 86400  # 上海时区当前固定偏移，不依赖运行机器的时区数据库。


def day_start(at: float) -> int:
    """返回事件所属营业日的 UTC 起点秒数。"""
    return floor((at + _OFFSET) / DAY_SECONDS) * DAY_SECONDS - _OFFSET


def period_start(at: float) -> int:
    return floor(at / _PERIOD) * _PERIOD


_KEY = "shop,camera,source,revision,quality,start"
_CHANNEL = "shop=? AND camera=? AND source=? AND revision=? AND quality=?"
_WINDOW = _CHANNEL + " AND start>=? AND start<?"
_COLUMNS = """shop TEXT NOT NULL, camera TEXT NOT NULL, source TEXT NOT NULL,
              revision INTEGER NOT NULL, quality TEXT NOT NULL, start INTEGER NOT NULL"""
_FLUSH_SECONDS = 5


def _load(value: str) -> Counter[int]:
    return Counter({int(k): v for k, v in json.loads(value).items()})


def _merge(first: str, second: str) -> str:
    return json.dumps(_load(first) + _load(second))


@dataclass(slots=True)
class _Zone:
    histogram: Counter[int] = field(default_factory=Counter)
    unknown: float = 0.0

    def stats(self) -> tuple[float, float, float, float]:
        valid = sum(self.histogram.values())
        person = sum(k * v for k, v in self.histogram.items())
        empty = self.histogram[0]
        return person, valid - empty, empty, valid

    def summary(self, elapsed: float, count: tuple[int, int]) -> dict:
        person, occupied, empty, valid = self.stats()
        p95 = None
        cutoff = valid * 0.95
        for n, seconds in sorted(self.histogram.items()):
            cutoff -= seconds
            if cutoff <= 1e-7:
                p95 = n
                break
        if not round(valid, 3):
            # 跨日切片可能不足半毫秒，不能向客户端发送时长为零的百分位。
            person, p95 = 0.0, None
        return {
            "current": count[0],
            "uncertain": count[1],
            "personSeconds": round(person, 3),
            "occupiedSeconds": round(occupied, 3),
            "emptySeconds": round(empty, 3),
            "validSeconds": round(valid, 3),
            "unknownSeconds": round(self.unknown, 3),
            "elapsedSeconds": round(elapsed, 3),
            "p95": p95,
        }


@dataclass(slots=True)
class _Totals:
    zones: dict[str, _Zone]
    dwell: Counter[int] = field(default_factory=Counter)
    seconds: float = 0.0
    through: float = 0.0

    def add(self, sample: Reading, until: float, duration: float) -> None:
        self.through = until
        self.seconds += duration
        for cell in sample.cells:
            self.dwell[cell] += duration
        for key, (n, uncertain) in sample.counts.items():
            if uncertain:
                self.zones[key].unknown += duration
            else:
                self.zones[key].histogram[n] += duration


class Business:
    """写入与原始门线事件共用事务。采样间隔对半归给两端，不匹配或保存身份。"""

    def __init__(
        self,
        db: sqlite3.Connection,
        identity: tuple,
        areas: tuple[str, ...],
        entrance: bool,
        at: float,
    ):
        self._db, self._identity = db, identity
        self._areas, self._entrance = areas, entrance
        db.create_function("merge_seconds", 2, _merge)
        db.execute(f"""CREATE TABLE IF NOT EXISTS zone_occupancy_5m (
            {_COLUMNS}, area TEXT NOT NULL, person_seconds REAL NOT NULL,
            occupied_seconds REAL NOT NULL, empty_seconds REAL NOT NULL,
            valid_seconds REAL NOT NULL, unknown_seconds REAL NOT NULL,
            count_histogram TEXT NOT NULL, PRIMARY KEY ({_KEY},area)) WITHOUT ROWID""")
        db.execute(f"""CREATE TABLE IF NOT EXISTS entrance_flow_5m (
            {_COLUMNS}, entries INTEGER NOT NULL, exits INTEGER NOT NULL,
            uncertain INTEGER NOT NULL, valid_seconds REAL NOT NULL,
            PRIMARY KEY ({_KEY})) WITHOUT ROWID""")
        db.execute(f"""CREATE TABLE IF NOT EXISTS heat_5m (
            {_COLUMNS}, dwell TEXT NOT NULL, valid_seconds REAL NOT NULL, through REAL NOT NULL,
            PRIMARY KEY ({_KEY})) WITHOUT ROWID""")
        self._pending: dict[int, _Totals] = {}
        self._last: tuple[float, Reading] | None = None
        self._flushed: float | None = None
        self._restore(day_start(at))

    def _empty(self) -> _Totals:
        return _Totals({k: _Zone() for k in self._areas})

    def _restore(self, day: int) -> None:
        """只恢复当前日期、机位与修订，多次重启不重置已保存的统计。"""
        self._day = day
        self._today = self._empty()
        args = (*self._identity, day, day + DAY_SECONDS)
        self._watermark = day
        for area, hist, unknown in self._db.execute(
            f"SELECT area,count_histogram,unknown_seconds FROM zone_occupancy_5m WHERE {_WINDOW}",
            args,
        ):
            if area in self._today.zones:
                zone = self._today.zones[area]
                zone.histogram.update(_load(hist))
                zone.unknown += unknown
        for heat, seconds, through in self._db.execute(
            f"SELECT dwell,valid_seconds,through FROM heat_5m WHERE {_WINDOW}", args
        ):
            self._today.dwell.update(_load(heat))
            self._today.seconds += seconds
            self._watermark = max(self._watermark, through)
        self._as_of = self._watermark
        self._heat_time: float | None = None
        self._heat: dict = {}

    def _slice(self, start: float, end: float, sample: Reading) -> None:
        while start < end:
            bucket = period_start(start)
            until = min(bucket + _PERIOD, end)
            if day_start(start) != self._day:
                self._restore(day_start(start))
            begin = max(start, self._watermark)
            if until > begin:
                if bucket not in self._pending:
                    self._pending[bucket] = self._empty()
                self._pending[bucket].add(sample, until, until - begin)
                self._today.add(sample, until, until - begin)
            start = until

    def observe(self, at: float, sample: Reading, *, gap: bool) -> bool:
        """返回是否到达提交点。断流、换档与重启不外推。"""
        if self._last is not None and not gap:
            previous, reading = self._last
            mid = (at + previous) / 2
            self._slice(previous, mid, reading)
            self._slice(mid, at, sample)
        if day_start(at) != self._day:
            self._restore(day_start(at))
        boundary = self._last is not None and period_start(
            self._last[0]
        ) != period_start(at)
        self._last = at, sample
        self._as_of = max(at, self._watermark)
        if self._flushed is None:
            self._flushed = at
        return boundary or at - self._flushed >= _FLUSH_SECONDS

    def zone(self, key: str, *, since: float | None = None) -> dict:
        count = self._last[1].counts[key] if self._last else (0, 0)
        start = self._day if since is None else max(self._day, since)
        return self._today.zones[key].summary(self._as_of - start, count)

    def heat(self) -> dict:
        if self._heat_time is None or self._as_of - self._heat_time >= 30:
            self._heat_time = self._as_of
            self._heat = {
                "width": WIDTH,
                "height": HEIGHT,
                "validSeconds": round(self._today.seconds, 3),
                "dwell": [
                    round(self._today.dwell[i], 3) for i in range(WIDTH * HEIGHT)
                ],
            }
        return self._heat

    def write(self, events: list[Event]) -> None:
        """由 Store 在锁定的事务中调用。延后确认的进出按真实发生桶单独入账。"""
        flows: dict[int, Counter[str]] = {}
        for start, delta in self._pending.items():
            key = (*self._identity, start)
            if self._entrance:
                flows[start] = Counter()
            self._db.executemany(
                """INSERT INTO zone_occupancy_5m VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)
                 ON CONFLICT DO UPDATE SET
                 person_seconds=person_seconds+excluded.person_seconds,
                 occupied_seconds=occupied_seconds+excluded.occupied_seconds,
                 empty_seconds=empty_seconds+excluded.empty_seconds,
                 valid_seconds=valid_seconds+excluded.valid_seconds,
                 unknown_seconds=unknown_seconds+excluded.unknown_seconds,
                 count_histogram=merge_seconds(count_histogram,excluded.count_histogram)""",
                (
                    (
                        *key,
                        area,
                        *zone.stats(),
                        zone.unknown,
                        json.dumps(zone.histogram),
                    )
                    for area, zone in delta.zones.items()
                ),
            )
            self._db.execute(
                """INSERT INTO heat_5m VALUES (?,?,?,?,?,?,?,?,?)
                 ON CONFLICT DO UPDATE SET dwell=merge_seconds(dwell,excluded.dwell),
                 valid_seconds=valid_seconds+excluded.valid_seconds,through=max(through,excluded.through)""",
                (*key, json.dumps(delta.dwell), delta.seconds, delta.through),
            )
        if self._entrance:
            for event in events:
                if event.kind in ("in", "out", "uncertain"):
                    flows.setdefault(period_start(event.at), Counter())[event.kind] += 1
        for start, counts in flows.items():
            seconds = self._pending[start].seconds if start in self._pending else 0
            self._db.execute(
                """INSERT INTO entrance_flow_5m VALUES (?,?,?,?,?,?,?,?,?,?)
                 ON CONFLICT DO UPDATE SET entries=entries+excluded.entries,
                 exits=exits+excluded.exits,uncertain=uncertain+excluded.uncertain,
                 valid_seconds=valid_seconds+excluded.valid_seconds""",
                (
                    *self._identity,
                    start,
                    counts["in"],
                    counts["out"],
                    counts["uncertain"],
                    seconds,
                ),
            )

    def committed(self, at: float, closing: bool) -> None:
        self._flushed = at
        self._pending.clear()
        if closing:
            self._last = None
            self._heat_time = None
