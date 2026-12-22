"""门店客流本地仓储。按 UTC 秒提交五分钟桶、待发修订及消费游标，持久层不接收轨迹和图像。"""

import csv
import json
import math
import re
import sqlite3
from bisect import bisect_left
from collections.abc import Iterator, Sequence
from contextlib import closing
from dataclasses import dataclass, field
from pathlib import Path
from types import TracebackType
from typing import Self, TextIO

from .calibration_receipt import CommitSignal
from .types import HEAT_HEIGHT, HEAT_WIDTH, Event, HeatDelta, rule_version

WINDOW = 300  # UTC 左闭右开的固定桶长，单位为秒。
_HEAT_GRID = f"v1.{HEAT_WIDTH}x{HEAT_HEIGHT}"  # 区分网格与入格口径，旧汇总不按新算法解释。
_CELLS = HEAT_WIDTH * HEAT_HEIGHT  # 每个矩阵的总格数。
BOUNDS = (1, 2, 5, 10, 15, 20, 30, 45, 60, 90, 120, 180, 300, 600, 900, 1800, 3600)  # 最后一格另计溢出。
QUALITY = frozenset({
    "frames", "supplied_frames",  # 成功分析和供帧数。
    "dropped", "overwritten", "late",  # 跳号、被覆盖、过龄。
    "failed", "invalid", "reset", "clock",  # 推理、协议、切代和时钟异常。
    "degraded", "source_degraded", "unavailable", "overloaded", "association_failed",  # 降档、缺测、限流、关联失败。
})
EVENTS = {
    "view": ("visible", "left", "right", "both"),  # 视野内可见与截断。
    "zone": ("enter", "dwell", "left", "right", "both", "estimated"),  # 有界区域。
    "door": ("in", "out", "uncertain"),  # 有限门线。
}

_SCHEMA = """
CREATE TABLE IF NOT EXISTS device (
    slot INTEGER PRIMARY KEY CHECK(slot=1), shop TEXT NOT NULL, gateway TEXT NOT NULL
);
-- 序号仅用于显示。删除或调整配置顺序不改变历史名称。
CREATE TABLE IF NOT EXISTS labels (id INTEGER PRIMARY KEY, channel TEXT UNIQUE);
-- 生效版本与显示名称无关，同版只能续用相同的分析口径。
CREATE TABLE IF NOT EXISTS bindings (
    channel TEXT PRIMARY KEY, revision INTEGER, fingerprint TEXT, effective INTEGER
);
-- 每路最多一行。opened 仅保存各项进行中的片段数量，用于异常退出后的截断。
CREATE TABLE IF NOT EXISTS progress (
    channel TEXT PRIMARY KEY, version TEXT, second INTEGER, cursor TEXT, opened TEXT
);
-- dirty=1 即待发，直接持有最新完整修订。旧确认不得清除更新后的修订。
CREATE TABLE IF NOT EXISTS buckets (
    channel TEXT, version TEXT, key TEXT, start INTEGER, revision INTEGER, body TEXT, dirty INTEGER,
    PRIMARY KEY(channel,version,key,start)
);
CREATE INDEX IF NOT EXISTS by_time ON buckets(start,channel,key,version);
CREATE INDEX IF NOT EXISTS outbox ON buckets(start) WHERE dirty=1;
CREATE INDEX IF NOT EXISTS confirmed ON buckets(start) WHERE dirty=0;
-- 只在本机按五分钟累计。两列 JSON 是格号到累计量的稀疏映射，绝不进入补传或导出。
CREATE TABLE IF NOT EXISTS heatmaps (
    channel TEXT, version TEXT, grid TEXT, start INTEGER, first INTEGER, valid REAL,
    dwell TEXT, passages TEXT, PRIMARY KEY(channel,version,grid,start)
) WITHOUT ROWID;
"""


def _merge_cells(total: dict[int, float], delta: dict[int, float] | dict[int, int]) -> None:
    """按有效格号累加稀疏非负值，确保范围和数字有限，不接受额外元数据。"""
    for key, value in delta.items():
        if (type(key) is not int or not 0 <= key < _CELLS
                or type(value) not in (int, float) or not 0 <= value < math.inf):
            raise ValueError("热度矩阵增量无效")
        total[key] = total.get(key, 0) + value


def identifier(value: object) -> bool:
    """仅允许可公开的短编号进入桶键和 CSV，避免自由文本或公式混入。"""
    return isinstance(value, str) and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}", value) is not None


def _histogram() -> list[int]:
    """创建独立的时长直方图，区间按右闭边界合并。"""
    return [0] * (len(BOUNDS) + 1)


@dataclass
class Bucket:
    """单项累计量与传输白名单，first、until 是本修订实际纳入计划的首尾 UTC 秒。"""

    channel: str
    version: str
    key: str
    start: int
    kind: str
    first: int
    until: int
    revision: int = 0
    planned_seconds: int = 0
    supplied_seconds: int = 0
    valid_seconds: float = 0.0
    person_seconds: float = 0.0
    peak: int = 0
    quality: dict[str, int] = field(default_factory=dict)
    counts: dict[str, int] = field(default_factory=dict)
    duration: float = 0.0
    estimated_seconds: float = 0.0
    histogram: list[int] = field(default_factory=_histogram)

    def identity(self) -> tuple[str, str, str, int]:
        """本地库绑定唯一店和网关，桶结束为固定偏移。"""
        return self.channel, self.version, self.key, self.start

    def add_event(self, event: Event) -> None:
        """按原事件时间更新对应桶，只有完整停留与连续可见片段进入各自分布。"""
        kind = event.kind
        if kind not in EVENTS[self.kind] or not 0 <= event.seconds < math.inf:
            raise ValueError("事件不属于该统计项或时长无效")
        self.counts[kind] = self.counts.get(kind, 0) + 1
        if kind in ("visible", "dwell"):
            self.histogram[bisect_left(BOUNDS, event.seconds)] += 1
            self.duration += event.seconds
        elif kind == "estimated":
            self.estimated_seconds += event.seconds

    def _percentile(self, percent: int) -> int | None:
        """至少十个样本且截断不超过一半才返回分位所在格上界，溢出则留空。"""
        size = sum(self.histogram)
        if size < 10 or sum(self.counts.get(key, 0) for key in ("left", "right", "both")) > size:
            return None
        rank = math.ceil(size * percent / 100)
        for upper, count in zip(BOUNDS, self.histogram, strict=False):
            rank -= count
            if rank <= 0:
                return upper
        return None

    def report(self, shop: str, gateway: str) -> dict[str, object]:
        """只投影已启用且存在有效观测的业务字段，零值与整桶缺测分开。"""
        valid = self.valid_seconds
        presence = valid > 0 and self.kind != "door"
        row: dict[str, object] = {
            "shop": shop, "gateway": gateway, "channel": self.channel, "key": self.key,
            "kind": self.kind, "version": self.version, "revision": self.revision,
            "start": self.start, "end": self.start + WINDOW, "first": self.first, "until": self.until,
            "planned_seconds": self.planned_seconds, "supplied_seconds": self.supplied_seconds,
            "valid_seconds": valid, "coverage": valid / self.planned_seconds,
            "status": "missing" if not valid else "ok" if valid == self.planned_seconds else "partial",
            "quality": self.quality, "person_seconds": self.person_seconds if presence else None,
            "average": self.person_seconds / valid if presence else None, "peak": self.peak if presence else None,
            "histogram": self.histogram if presence else None,
            "p50_upper": self._percentile(50) if presence else None,
            "p90_upper": self._percentile(90) if presence else None,
            "estimated_seconds": self.estimated_seconds if valid and self.kind == "zone" else None,
        }
        for key in ("in", "out", "uncertain", "enter", "left", "right", "both", "visible", "dwell"):
            enabled = valid and key in EVENTS[self.kind]
            count = self.counts.get(key, 0) if enabled else None
            if key in ("visible", "dwell"):
                row[key + "_count"] = count
                row[key + "_seconds"] = self.duration if enabled else None
            else:
                row[key] = count
        return row


class Store:
    """单门店单网关持久化边界，每次提交以通道计划秒为最小重放单位。"""

    def __init__(self, path: Path, shop: str, gateway: str) -> None:
        """绑定仓库身份，开启 WAL 和同步提交，禁止其他门店复用队列。"""
        if not identifier(shop) or not identifier(gateway):
            raise ValueError("门店或网关标识无效")
        self.shop, self.gateway = shop, gateway
        self._path = path
        self._signal = CommitSignal(path)
        self._db = sqlite3.connect(path, timeout=2)
        try:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("PRAGMA synchronous=FULL")
            self._db.executescript(_SCHEMA)
            with self._db:
                self._db.execute("INSERT OR IGNORE INTO device VALUES(1,?,?)", (shop, gateway))
                if self._db.execute("SELECT shop,gateway FROM device").fetchone() != (shop, gateway):
                    raise ValueError("仓库与门店或网关不符")
        except BaseException:
            self._db.close()
            raise

    @property
    def path(self) -> Path:
        """供启动层将实时观测通知绑定到当前仓库，不暴露数据库连接。"""
        return self._path

    def __enter__(self) -> Self:
        """提供本地仓储生命周期。"""
        return self

    def __exit__(self, exc_type: type[BaseException] | None, exc: BaseException | None,
                 traceback: TracebackType | None) -> None:
        """失败时保留已经提交的修订。"""
        self.close()

    def close(self) -> None:
        """关闭连接并释放 SQLite 持有的资源。"""
        self._db.close()

    def label(self, channel: str) -> str:
        """分配持久的默认名，改名与恢复默认名均不改变本序号。"""
        if not identifier(channel):
            raise ValueError("通道标识无效")
        with self._db:
            self._db.execute("INSERT OR IGNORE INTO labels(channel) VALUES(?)", (channel,))
            index, = self._db.execute("SELECT id FROM labels WHERE channel=?", (channel,)).fetchone()
        letters = ""
        while index:
            index, rest = divmod(index - 1, 26)
            letters = chr(65 + rest) + letters
        return "区域 " + letters

    def bind(self, channel: str, revision: int, fingerprint: str, effective: int) -> None:
        """在写锁内校验配置版本。相同版本可跨计划重复启用，旧修订不能覆盖已处理区间。"""
        if (not identifier(channel) or type(revision) is not int or not 1 <= revision < 2**31
                or not re.fullmatch("[0-9a-f]{64}", fingerprint)
                or type(effective) is not int or effective < 0):
            raise ValueError("通道版本参数无效")
        with self._db:
            self._db.execute("BEGIN IMMEDIATE")
            current = self._db.execute("SELECT revision,fingerprint FROM bindings WHERE channel=?",
                                       (channel,)).fetchone()
            if current == (revision, fingerprint):
                return
            if current and current[0] >= revision:
                raise ValueError("通道修订过期或同版分析规则发生变化")
            progress = self.resume(channel)
            if progress and effective <= progress[0]:
                raise ValueError("新修订不得覆盖已结算的计划秒")
            self._db.execute("INSERT OR REPLACE INTO bindings VALUES(?,?,?,?)",
                             (channel, revision, fingerprint, effective))

    def resume(self, channel: str) -> tuple[int, str] | None:
        """返回最后已落盘的计划秒和相应取帧游标，未写入过则返回空。"""
        row = self._db.execute("SELECT second,cursor FROM progress WHERE channel=?", (channel,)).fetchone()
        return (row[0], row[1]) if row else None

    def _get(self, channel: str, version: str, key: str, start: int) -> Bucket | None:
        """按完整本地键读取累计量，事件修订不能穿越配置边界。"""
        row = self._db.execute("SELECT body FROM buckets WHERE channel=? AND version=? AND key=? AND start=?",
                               (channel, version, key, start)).fetchone()
        return Bucket(**json.loads(row[0])) if row else None

    def _save(self, bucket: Bucket) -> None:
        """在处理游标事务内递增版本，待发内容与查询结果同源。"""
        bucket.revision += 1
        self._db.execute("INSERT OR REPLACE INTO buckets VALUES(?,?,?,?,?,?,1)",
                         (*bucket.identity(), bucket.revision, json.dumps(vars(bucket), allow_nan=False)))

    def _truncate(self, channel: str, version: str, second: int, opened: str) -> None:
        """对异常退出时剩余的匿名开放计数补一次右截断。"""
        for key, count in json.loads(opened).items():
            if count:
                bucket = self._get(channel, version, key, second // WINDOW * WINDOW)
                if not bucket:
                    raise ValueError("未闭合片段丢失对应统计桶")
                bucket.counts["right"] = bucket.counts.get("right", 0) + count
                self._save(bucket)

    def recover(self) -> None:
        """单写入者启动或正常停止时调用。幂等结清开放片段，不恢复路径。"""
        with self._db:
            self._db.execute("BEGIN IMMEDIATE")
            for row in self._db.execute("SELECT channel,version,second,opened FROM progress WHERE opened!='{}'"):
                self._truncate(*row)
            self._db.execute("UPDATE progress SET opened='{}' WHERE opened!='{}'")

    def _save_heat(self, channel: str, version: str, start: int, second: int,
                   valid: float, delta: HeatDelta) -> None:
        """在游标写事务内合并本秒的有效时长、人秒与经过次数。有效空场也保留时长。"""
        key = channel, version, _HEAT_GRID, start
        row = self._db.execute(
            "SELECT first,valid,dwell,passages FROM heatmaps WHERE channel=? AND version=? AND grid=? AND start=?",
            key).fetchone()
        first, covered, old_dwell, old_passages = row or (second, 0., "{}", "{}")
        dwell = {int(cell): value for cell, value in json.loads(old_dwell).items()}
        passages = {int(cell): value for cell, value in json.loads(old_passages).items()}
        if any(type(count) is not int for count in delta.passages.values()):
            raise ValueError("经过次数无效")
        _merge_cells(dwell, delta.dwell)
        _merge_cells(passages, delta.passages)
        self._db.execute("INSERT OR REPLACE INTO heatmaps VALUES(?,?,?,?,?,?,?,?)",
                         (*key, first, covered + valid,
                          json.dumps(dwell, allow_nan=False), json.dumps(passages, allow_nan=False)))

    @staticmethod
    def heat_windows(path: Path, shop: str, gateway: str, channel: str, revision: int, fingerprint: str,
                     windows: Sequence[tuple[int, int]], *, passages: bool) -> list[tuple[float, dict[int, float]]]:
        """从同一只读快照提取本窗及至多三个历史对照窗。绝不创建、迁移数据库或读取轨迹。"""
        if (not 1 <= len(windows) <= 4 or any(
                not 0 < end - start <= 86400 or end % WINDOW for start, end in windows)):
            raise ValueError("热度查询窗口无效")
        if path.is_symlink():
            raise PermissionError("热度仓库不能为符号链接")
        if not path.is_file():
            return []
        uri = path.absolute().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=.5)) as db:
            db.execute("PRAGMA trusted_schema=OFF")
            db.execute("BEGIN")
            if db.execute("SELECT shop,gateway FROM device WHERE slot=1").fetchone() != (shop, gateway):
                raise PermissionError("热度仓库与授权门店不符")
            current = db.execute("SELECT revision,fingerprint FROM bindings WHERE channel=?", (channel,)).fetchone()
            if current != (revision, fingerprint) or not db.execute(
                    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='heatmaps'").fetchone():
                return []
            result: list[tuple[float, dict[int, float]]] = []
            for start, end in windows:
                # 授权自桶中间开始时，整个桶若已包含更早的数据，不能按比例猜测或泄露。
                values: dict[int, float] = {}
                covered = 0.
                for valid, cells in db.execute(
                        "SELECT valid,CASE WHEN ? THEN passages ELSE dwell END FROM heatmaps "
                        "WHERE channel=? AND version=? AND grid=? AND start>=? AND start<? AND first>=?",
                        (passages, channel, rule_version(revision, fingerprint), _HEAT_GRID,
                         start // WINDOW * WINDOW, end, start)):
                    covered += valid
                    _merge_cells(values, {int(cell): value for cell, value in json.loads(cells).items()})
                result.append((covered, values))
            return result

    def write(self, channel: str, version: str, second: int, cursor: str, kinds: dict[str, str], *,
              valid: float = 0.0, supplied: bool = False,
              person_seconds: dict[str, float] | None = None, peak: dict[str, int] | None = None,
              events: Sequence[Event] = (), opened: dict[str, int] | None = None,
              heat: HeatDelta | None = None,
              valid_by_key: dict[str, float] | None = None, heat_valid: float | None = None,
              quality: dict[str, int] | None = None, _gap: int = 0) -> bool:
        """原子提交同通道各项；空间缺证可用独立有效秒，缺省保持旧调用口径。"""
        quality = quality or {}
        valid_by_key = valid_by_key or {}
        heat_valid = valid if heat_valid is None else heat_valid
        opened = {key: count for key, count in (opened or {}).items() if count}
        if (not identifier(channel) or not identifier(version) or not kinds or not 0 <= valid <= 1
                or type(second) is not int or second < 0 or not 0 <= _gap <= WINDOW
                or any(not identifier(key) or kind not in EVENTS for key, kind in kinds.items())
                or any(name not in QUALITY or type(n) is not int or n < 0 for name, n in quality.items())
                or any(kinds.get(k) not in ("view", "zone") or type(n) is not int or n < 0
                       for k, n in opened.items())
                or any(key not in kinds or type(value) not in (int, float) or not 0 <= value <= valid
                       for key, value in valid_by_key.items())
                or type(heat_valid) not in (int, float) or not 0 <= heat_valid <= valid):
            raise ValueError("本地计量参数无效")
        start = second // WINDOW * WINDOW
        until = second + (_gap or 1)
        if until > start + WINDOW:
            raise ValueError("补缺区间不可跨桶")
        with self._db:
            self._db.execute("BEGIN IMMEDIATE")
            rule = self._db.execute("SELECT revision,fingerprint,effective FROM bindings WHERE channel=?",
                                    (channel,)).fetchone()
            if rule and (rule_version(rule[0], rule[1]) != version or second < rule[2]):
                raise ValueError("拒绝已被替换或尚未生效的规则写入")
            previous = self._db.execute("SELECT version,second,opened FROM progress WHERE channel=?",
                                        (channel,)).fetchone()
            if previous:
                if second <= previous[1]:
                    return False
                if previous[0] != version or second != previous[1] + 1 or _gap:
                    self._truncate(channel, *previous)
            touched: dict[tuple[str, int], Bucket] = {}
            for key, kind in kinds.items():
                bucket = self._get(channel, version, key, start) or Bucket(
                    channel, version, key, start, kind, second, until)
                if bucket.kind != kind:
                    raise ValueError("变更用途需要新配置版本")
                touched[key, start] = bucket
                bucket.until = until
                bucket.planned_seconds += until - second
                bucket.supplied_seconds += int(supplied)
                item_valid = valid_by_key.get(key, valid)
                bucket.valid_seconds += item_valid
                for reason, count in quality.items():
                    bucket.quality[reason] = bucket.quality.get(reason, 0) + count
                if kind != "door" and item_valid:
                    value = (person_seconds or {}).get(key, 0.0)
                    high = (peak or {}).get(key, 0)
                    if not 0 <= value < math.inf or type(high) is not int or high < 0:
                        raise ValueError("区域人数积分无效")
                    bucket.person_seconds += value
                    bucket.peak = max(bucket.peak, high)
            for event in events:
                if event.key not in kinds or not 0 <= event.at < until:
                    raise ValueError("事件超出当前结算范围")
                original = math.floor(event.at / WINDOW) * WINDOW
                identity = event.key, original
                prior = touched.get(identity) or self._get(channel, version, *identity)
                if prior is None or not prior.first <= event.at < prior.until:
                    raise ValueError("事件未落在该版本计划内")
                prior.add_event(event)
                touched[identity] = prior
            for bucket in touched.values():
                self._save(bucket)
            if heat is not None and heat_valid:
                self._save_heat(channel, version, start, second, heat_valid, heat)
            self._db.execute("INSERT OR REPLACE INTO progress VALUES(?,?,?,?,?)",
                             (channel, version, until - 1, cursor, json.dumps(opened)))
        if rule and valid > 0:
            facts = {key for key in kinds if valid_by_key.get(key, valid) > 0}
            if heat is not None and heat_valid:
                facts.add("@heat")
            self._signal.notify(channel, version, facts)
        return True

    def gap(self, channel: str, version: str, start: int, end: int, cursor: str, kinds: dict[str, str]) -> None:
        """按独立计划补齐停机区间 [start,end)，逐桶提交且允许中途退出后重复调用。"""
        previous = self.resume(channel)
        if previous:
            start = max(start, previous[0] + 1)
        while start < end:
            until = min(end, (start // WINDOW + 1) * WINDOW)
            self.write(channel, version, start, cursor, kinds, quality={"unavailable": until - start},
                       _gap=until - start)
            start = until

    def _reports(self, start: int, end: int) -> Iterator[dict[str, object]]:
        """按窗口选择实际纳入计划的相交桶，完整输出修订，不对局部查询按比例估算。"""
        if start >= end:
            raise ValueError("查询时间窗为空")
        for body, in self._db.execute(
                "SELECT body FROM buckets WHERE start>? AND start<? ORDER BY start,channel,key,version",
                (start - WINDOW, end)):
            bucket = Bucket(**json.loads(body))
            if bucket.first < end and bucket.until > start:
                yield bucket.report(self.shop, self.gateway)

    def rows(self, start: int, end: int) -> list[dict[str, object]]:
        """返回有界窗口，较大结果用流式 CSV。"""
        result: list[dict[str, object]] = []
        for row in self._reports(start, end):
            if len(result) >= 8192:
                raise ValueError("结果过大，请缩小窗口或导出 CSV")
            result.append(row)
        return result

    def export(self, start: int, end: int, out: TextIO) -> None:
        """流式输出匿名汇总，嵌套直方图和质量计数使用 JSON 表示。"""
        writer = csv.writer(out)
        for index, row in enumerate(self._reports(start, end)):
            if index == 0:
                writer.writerow(row.keys())
            writer.writerow(json.dumps(v, sort_keys=True) if isinstance(v, (dict, list)) else v
                            for v in row.values())

    def pending(self) -> int:
        """返回尚未获确认的不同统计桶数。"""
        return int(self._db.execute("SELECT COUNT(*) FROM buckets WHERE dirty=1").fetchone()[0])

    def prune_confirmed(self, before: int) -> int:
        """只清理已获确认的完整旧桶。保留游标所在桶供异常恢复，不改待发修订或离线热度。"""
        with self._db:
            removed = self._db.execute(
                "DELETE FROM buckets WHERE rowid IN ("
                "SELECT b.rowid FROM buckets b WHERE b.dirty=0 AND b.start<=? "
                "AND NOT EXISTS (SELECT 1 FROM progress p WHERE p.channel=b.channel "
                "AND p.version=b.version AND p.second>=b.start AND p.second<b.start+?) "
                "ORDER BY b.start LIMIT 256)", (before - WINDOW, WINDOW))
            return removed.rowcount

    def batch(self, limit: int) -> list[Bucket]:
        """按时间顺序读取待发批次，不在网络等待期间持有事务。"""
        if type(limit) is not int or not 1 <= limit <= 64:
            raise ValueError("补传批大小需为 1–64")
        return [Bucket(**json.loads(body)) for body, in self._db.execute(
            "SELECT body FROM buckets WHERE dirty=1 ORDER BY start LIMIT ?", (limit,))]

    def acknowledge(self, buckets: Sequence[Bucket]) -> int:
        """仅确认精确匹配的修订，发送期间发生了更正则留待下轮。"""
        with self._db:
            result = self._db.executemany(
                "UPDATE buckets SET dirty=0 WHERE channel=? AND version=? AND key=? AND start=? "
                "AND revision=? AND dirty=1", [(*bucket.identity(), bucket.revision) for bucket in buckets])
            return result.rowcount
