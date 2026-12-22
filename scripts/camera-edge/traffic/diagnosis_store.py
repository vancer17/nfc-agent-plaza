"""仅对本店 B1 的两个同期窗口汇总已结算的完整五分钟桶。"""

import json
import sqlite3

from .config import Channel
from .sharing_store import SharingStore, SourceInvalid, unique_fields
from .store import BOUNDS, EVENTS, WINDOW, Bucket

# 限制单次事务的最坏扫描和返回量。超过预算整次标为不可用，禁止截断后冒充全量。
_MAX_SLOTS = 100_000
_MAX_ROWS = 256
_METRICS = (
    "valid_seconds", "person_seconds", "average", "peak", "histogram", "estimated_seconds",
    "in", "out", "uncertain", "enter", "left", "right", "both", "visible_count", "visible_seconds",
    "dwell_count", "dwell_seconds", "p50_upper", "p90_upper",
)


def _count(value: object) -> bool:
    """核对可由工作台无损接收的非负计数。

    :param value: 仓储正文中的单值。
    :returns: 是否为 JavaScript 安全整数。
    """
    return type(value) is int and 0 <= value < 2**53


def _accumulate(total: Bucket, start: int, revision: int, body: str) -> bool:
    """核准正文与索引身份，按原始累计量合并。缺秒的计划片段不算整桶。

    :param total: 同一机位、规则、统计项和比较周期内的累计量。
    :param start: 来自复合主键的 UTC 起点。
    :param revision: 写入事务保存的最高统计修订。
    :param body: 该修订的原始 JSON。
    :returns: 是否存在完整结算记录，包括已确认缺测的整桶。
    """
    if not isinstance(body, str) or len(body) > 65536:
        raise ValueError
    raw = json.loads(body, object_pairs_hook=unique_fields)
    if not isinstance(raw, dict) or raw.keys() != vars(total).keys():
        raise ValueError
    item = Bucket(**raw)
    if (item.identity() != (total.channel, total.version, total.key, start) or item.kind != total.kind
            or not all(_count(n) for n in (revision, item.revision, item.start, item.first, item.until,
                                            item.planned_seconds, item.peak))
            or not revision or revision != item.revision
            or not all(type(n) in (int, float) and 0 <= n < 2**53
                       for n in (item.person_seconds, item.duration, item.estimated_seconds, item.valid_seconds))
            or item.valid_seconds > item.planned_seconds
            or not isinstance(item.counts, dict)
            or any(k not in EVENTS[item.kind] or not _count(v) for k, v in item.counts.items())
            or not isinstance(item.histogram, list) or len(item.histogram) != len(BOUNDS) + 1
            or not all(_count(n) for n in item.histogram)
            or sum(item.histogram) != item.counts.get("dwell", 0) + item.counts.get("visible", 0)):
        raise ValueError
    if (item.first, item.until, item.planned_seconds) != (start, start + WINDOW, WINDOW):
        return False
    if item.valid_seconds:
        total.valid_seconds += item.valid_seconds
        total.person_seconds += item.person_seconds
        total.peak = max(total.peak, item.peak)
        total.duration += item.duration
        total.estimated_seconds += item.estimated_seconds
        for name, value in item.counts.items():
            total.counts[name] = total.counts.get(name, 0) + value
        for index, count in enumerate(item.histogram):
            total.histogram[index] += count
    return True


def _aggregate(db: sqlite3.Connection, channel: Channel, key: str, start: int, end: int) -> dict[str, object]:
    """在同一只读事务内合并一项指标，保留每个五分钟位置的修订号。

    :param db: 已通过归属和授权核验的快照。
    :param channel: 当前获准机位。
    :param key: 该通道唯一统计项。
    :param start: 与授权及计划相交后的第一个整桶起点，UTC 秒。
    :param end: 最后一个整桶的右开边界，UTC 秒。
    :returns: 缺测保留空值的统计量及来源修订。零修订表示未交付整桶。
    """
    total = Bucket(channel.key, channel.version, key, start, channel.kinds[key], start, end,
                   planned_seconds=end - start)
    revisions = [0] * ((end - start) // WINDOW)
    # buckets 的复合主键只保留经单写入者递增并替换的最高修订，不能再叠加待发队列。
    rows = db.execute(
        "SELECT b.start,b.revision,b.body FROM buckets b JOIN progress p "
        "ON p.channel=b.channel AND p.version=b.version "
        "WHERE b.channel=? AND b.version=? AND b.key=? AND b.start>=? AND b.start<? "
        "AND typeof(p.second)='integer' AND b.start+?<=p.second+1",
        (channel.key, channel.version, key, start, end, WINDOW))
    for slot, revision, body in rows:
        if not _count(slot) or slot % WINDOW:
            raise ValueError
        if _accumulate(total, slot, revision, body):
            revisions[(slot - start) // WINDOW] = revision
    report = total.report("", "")
    return {"key": key, "kind": total.kind, "version": total.version, "start": start, "end": end,
            "revisions": revisions, **{name: report[name] for name in _METRICS}}


def history(store: SharingStore, owner: str, shop: str, doors: set[str],
            periods: dict[str, tuple[int, int]]) -> list[dict[str, object]]:
    """在本店授权之内分别统计视野、区域和指定主门线，不把不同镜头的观测相加。

    :param store: 固定来源的只读仓储。
    :param owner: 当前组织。
    :param shop: 当前经营门店。
    :param doors: 已确认的主门线键，每个物理入口一个。
    :param periods: 本机入口已校验的上一期和本期 UTC 秒范围。
    :returns: 逐窗口、逐指标的有效观测及完整性信息。
    """
    rows: list[dict[str, object]] = []
    slots = 0
    with store.observations(owner, shop) as (db, plan, sources):
        if not doors <= {key for channel, _ in sources for key, kind in channel.kinds.items() if kind == "door"}:
            raise SourceInvalid
        for channel, effective in sources:
            for period, (first, until) in periods.items():
                start = (max(plan.start, effective, first) + WINDOW - 1) // WINDOW * WINDOW
                end = min(until, plan.end if plan.end is not None else until) // WINDOW * WINDOW
                if end <= start:
                    continue
                keys = [key for key, kind in channel.kinds.items() if kind != "door" or key in doors]
                slots += len(keys) * ((end - start) // WINDOW)
                if slots > _MAX_SLOTS or len(rows) + len(keys) > _MAX_ROWS:
                    raise ValueError
                for key in keys:
                    item = _aggregate(db, channel, key, start, end)
                    rows.append({"period": period, **item})
    return rows
