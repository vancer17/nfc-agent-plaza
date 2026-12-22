"""门店互联的客流只读仓储。

既有 P1、经营门店和 A2 账户由不同事务维护。每次查询重查实际归属、入口标定和
设备状态，交付前另取快照复核。只读进程不持有采集锁，不调用会初始化表的 Store。
"""

import json
import math
import os
import re
import sqlite3
import stat
from collections.abc import Iterator
from contextlib import closing, contextmanager
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import Literal, TypedDict

from camera_edge import active_inputs, private_dir

from .config import Channel, Plan, load_plan
from .maintenance import review
from .store import EVENTS, WINDOW, Bucket

WINDOW_MS = WINDOW * 1000  # 外部协议的固定窗口长度。
_SETTLE_MS = 15_000  # 计划末秒之后等待 P1 落库的时间预算。
_MAX_SOURCES = 64  # 单个网关登记的机位数上限。


class SourceInvalid(Exception):
    """本地授权或来源已不符合批准时的范围。"""


class LocalSource(TypedDict):
    """来源端本机目录。经营门店 ID 仅供本机归属核对，禁止写入跨端消息。"""

    id: str
    label: str
    shopId: str


class Summary(TypedDict):
    """向本机节点提供的最小统计投影，时刻和时长均为整数毫秒。"""

    state: Literal["complete", "partial", "missing", "pending", "waiting", "delayed", "unplanned", "unavailable"]
    start: int
    end: int
    asOf: int
    revision: int
    plannedMs: int
    validMs: int
    entries: int | None


@dataclass(frozen=True, slots=True)
class _Source:
    """仅在进程内携带的单条门线，标识不随门店或区域改名变化。"""

    shop_id: str
    label: str
    channel: Channel
    effective: int


@contextmanager
def _snapshot(path: Path, *, private: bool = False) -> Iterator[sqlite3.Connection]:
    """在本账号私有目录内打开固定 SQLite 仓储，兼容活动 WAL 写入器。

    :param path: 本地启动入口给定的绝对路径，不能经请求改变。
    :param private: 账户库还须满足 A2 的文件级私有权限要求。
    :yields: 不创建主库、拒绝写入、锁等待有上限的短事务连接。
    """
    private_dir(path.parent)
    item = path.lstat()
    if (not stat.S_ISREG(item.st_mode) or item.st_nlink != 1 or item.st_uid != os.getuid()
            or item.st_mode & (0o077 if private else 0o022)):
        raise PermissionError("本地仓储权限不符")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, timeout=.05)) as db:
        db.execute("PRAGMA query_only=ON")
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("BEGIN")
        yield db


def unique_fields(items: list[tuple[str, object]]) -> dict[str, object]:
    """拒绝重名字段，防止配置及桶正文用重复键改变核验结果。

    :param items: 解析器保留顺序的原始键值。
    :returns: 已去歧义的 JSON 对象。
    """
    fields = dict(items)
    if len(fields) != len(items):
        raise ValueError("存在重复字段")
    return fields


def _scope(raw: str, shop: str, plan: Plan) -> list[str]:
    """从 A2 长期绑定中提取本地网关的获准机位，不使用安装授权或预览票据。

    :param raw: 监控域已持久化的绑定正文。
    :param shop: 授权行指向的经营门店。
    :param plan: 当前本地计划。
    :returns: 绑定与计划匹配时的通道集合。
    """
    data = json.loads(raw, object_pairs_hook=unique_fields)
    if not isinstance(data, dict) or data.keys() - {
        "shop", "edgeShop", "gateway", "channels", "socket", "heat", "manage", "operate", "install",
    }:
        return []
    channels = data.get("channels")
    if (data.get("shop") != shop or data.get("edgeShop") != plan.shop or data.get("gateway") != plan.gateway
            or data.get("install", False) is not False or not isinstance(data.get("socket"), str)
            or not data["socket"].startswith("/") or len(data["socket"]) > 107
            or not isinstance(data.get("heat"), bool) or not isinstance(data.get("manage"), bool)
            or not isinstance(data.get("operate", False), bool)
            or not isinstance(channels, list) or not 1 <= len(channels) <= _MAX_SOURCES
            or not all(isinstance(key, str) and re.fullmatch("[a-z][a-z0-9_-]{0,47}", key) for key in channels)
            or len(set(channels)) != len(channels)):
        return []
    return channels


def _project(data: str, key: tuple[str, str, str, int], revision: int, first: int, until: int,
             plan: Plan, output: Summary) -> None:
    """比对正文身份、版本和计划片段。验证通过后投影进店次数。

    :param data: P1 写入器生成的单桶正文。
    :param key: 本次查询使用的完整复合主键。
    :param revision: 独立存储的统计修订号。
    :param first: 目标窗口内首个应结算的计划秒。
    :param until: 计划交集的右开边界。
    :param plan: 读取时核准的客流计划。
    :param output: 初态为不可用的响应，核验失败保持空值。
    """
    body = json.loads(data, object_pairs_hook=unique_fields)
    if not isinstance(body, dict) or not {"revision", "planned_seconds", "valid_seconds", "counts"} <= body.keys():
        return
    bucket = Bucket(**body)
    valid = bucket.valid_seconds
    if (bucket.identity() != key or bucket.kind != "door" or bucket.revision != revision
            or not all(type(n) is int for n in (bucket.revision, bucket.start, bucket.first,
                                                bucket.until, bucket.planned_seconds))
            or not 1 <= revision < 2**53 or (bucket.first, bucket.until, bucket.planned_seconds) != (
                first, until, until - first)
            or type(valid) not in (int, float) or not 0 <= valid <= bucket.planned_seconds
            or not isinstance(bucket.counts, dict) or any(
                name not in EVENTS["door"] or type(n) is not int or not 0 <= n < 2**53
                for name, n in bucket.counts.items())):
        return
    count = bucket.report(plan.shop, plan.gateway)["in"]
    output["revision"] = revision
    if valid == 0:
        output["state"] = "missing"
    elif type(count) is int and 0 <= count < 2**53:
        output["state"] = "complete" if valid == WINDOW else "partial"
        # 先判断完整性，再投影成整数。微小的正观测保留至少一毫秒。
        output["validMs"] = max(1, min(math.floor(valid * 1000), WINDOW_MS if valid == WINDOW else WINDOW_MS - 1))
        output["entries"] = count


def _read(db: sqlite3.Connection, plan: Plan, selected: _Source, since: int, now: int) -> Summary:
    """从同一客流快照读取唯一已结束窗口，禁止跨授权起点或拼接不同计划。

    :param db: 已核对网关和通道标定的事务。
    :param plan: 当前授权计划，可已自然到期。
    :param selected: 已确认的入口。
    :param since: 业务授权连续有效的起点，Unix 毫秒。
    :param now: A 节点当前时刻，Unix 毫秒。
    :returns: 结构固定的状态或已验证统计。
    """
    end = now // WINDOW_MS * WINDOW
    start = end - WINDOW
    output = Summary(state="unavailable", start=start * 1000, end=end * 1000, asOf=now, revision=0,
                     plannedMs=0, validMs=0, entries=None)
    channel = selected.channel
    if since > output["start"]:
        output["state"] = "waiting"
        return output
    first = max(start, plan.start)
    until = min(end, plan.end if plan.end is not None else end)
    if until <= first:
        output["state"] = "unplanned"
        return output
    if channel.door is None or selected.effective > first:
        return output
    output["plannedMs"] = (until - first) * 1000
    cursor = db.execute("SELECT version,second FROM progress WHERE channel=?", (channel.key,)).fetchone()
    if cursor and (cursor[0] != channel.version or type(cursor[1]) is not int):
        return output
    if not cursor or cursor[1] < until - 1:
        output["state"] = "pending" if now - until * 1000 < _SETTLE_MS else "delayed"
        return output
    key = (channel.key, channel.version, channel.door.key, start)
    row = db.execute("SELECT revision,body FROM buckets WHERE channel=? AND version=? AND key=? AND start=?",
                     key).fetchone()
    if row is None:
        output["state"] = "missing"
    elif type(row[0]) is int and isinstance(row[1], str) and len(row[1]) <= 65536:
        _project(row[1], key, row[0], first, until, plan, output)
    return output


@dataclass(frozen=True, slots=True)
class SharingStore:
    """本机查询的固定信任边界。站点和仓储位置全部由安装者设置。"""

    config: Path
    traffic: Path
    access: Path
    shops: Path
    origin: str

    def _bindings(self, owner: str, plan: Plan) -> dict[str, tuple[str, str, str]]:
        """交叉核验组织、当前监控映射及门店归属，只取必要的业务显示名。

        :param owner: 本机受信节点提交的经营主体。
        :param plan: 当前客流计划。
        :returns: 通道到本地店、绑定版本和名称的唯一映射。
        """
        result: dict[str, tuple[str, str, str]] = {}
        assigned: set[str] = set()
        with _snapshot(self.access, private=True) as access, _snapshot(self.shops) as shops:
            bindings = access.execute(
                "SELECT b.shop,b.id,b.binding FROM monitor_bindings b "
                "JOIN account_organizations o ON o.origin=b.origin "
                "WHERE o.owner=? AND b.origin=? AND json_extract(b.binding,'$.edgeShop')=? "
                "AND json_extract(b.binding,'$.gateway')=? LIMIT ?",
                (owner, self.origin, plan.shop, plan.gateway, _MAX_SOURCES + 1))
            for index, (shop, token, raw) in enumerate(bindings):
                if index >= _MAX_SOURCES:
                    raise SourceInvalid
                if (not isinstance(shop, str) or not re.fullmatch("[A-Za-z0-9_-]{1,90}", shop)
                        or not isinstance(token, str) or not re.fullmatch("[0-9a-f]{32}", token)
                        or not isinstance(raw, str) or len(raw) > 8192):
                    continue
                channels = _scope(raw, shop, plan)
                if not channels:
                    continue
                # 先检查所有安装映射。门店已移交或不在经营库时，残留的监控映射仍可能导致歧义。
                if assigned.intersection(channels):
                    raise SourceInvalid
                assigned.update(channels)
                row = shops.execute(
                    "SELECT json_extract(config,'$.merchant.name') FROM shops WHERE owner=? AND id=? "
                    "AND json_type(config,'$.merchant.id')='text' AND json_extract(config,'$.merchant.id')=id",
                    (owner, shop)).fetchone()
                if not row or not isinstance(row[0], str) or not row[0].strip() or not row[0].isprintable():
                    continue
                for channel in channels:
                    result[channel] = (shop, token, row[0].strip())
        return result

    @contextmanager
    def _snapshot(self, owner: str, *, doors_only: bool = True) -> Iterator[tuple[sqlite3.Connection | None, Plan, dict[str, _Source]]]:
        """读取来源和标定快照，配置改名不会改变授权标识，来源更换必须重新核对。

        :param owner: 当前本地组织。
        :param doors_only: 互联只读门线，经营诊断也可读取已授权视野和区域。
        :yields: 客流事务、计划和已核验的机位。
        """
        private_dir(self.config.parent)
        plan = load_plan(self.config)
        if doors_only and not any(channel.door for channel in plan.channels.values()):
            yield None, plan, {}
            return
        review(self.config, plan)
        bindings = self._bindings(owner, plan)
        devices = active_inputs(self.config.parent)
        sources: dict[str, _Source] = {}
        with _snapshot(self.traffic) as db:
            if (db.execute("PRAGMA application_id").fetchone() != (0,)
                    or db.execute("SELECT shop,gateway FROM device WHERE slot=1").fetchone() != (plan.shop, plan.gateway)):
                raise SourceInvalid
            for index, channel in enumerate(plan.channels.values(), 1):
                key = channel.key
                entrance = channel.door
                if (key not in bindings or key not in devices or (doors_only and entrance is None)
                        or devices[key][0] != channel.source):
                    continue
                shop, token, name = bindings[key]
                scope = [self.origin, owner, shop, token, plan.shop, plan.gateway, key, devices[key],
                         entrance.key if entrance else None, channel.revision, channel.fingerprint]
                current = db.execute("SELECT revision,fingerprint,effective FROM bindings WHERE channel=?",
                                     (key,)).fetchone()
                if (not current or current[:2] != (channel.revision, channel.fingerprint)
                        or type(current[2]) is not int or current[2] < 0):
                    continue
                effective = current[2]
                identity = sha256(json.dumps(scope, separators=(",", ":")).encode()).hexdigest()
                label = channel.label or f"入口 {index}"
                sources[identity] = _Source(shop, f"{name[:48]} · {label}", channel, effective)
            yield db, plan, sources

    @contextmanager
    def observations(self, owner: str, shop: str) -> Iterator[
        tuple[sqlite3.Connection, Plan, list[tuple[Channel, int]]]
    ]:
        """仅在两次授权快照一致时交付本店的历史汇总。

        :param owner: 本机诊断服务鉴权后的组织。
        :param shop: 该组织已开通诊断的经营门店。
        :yields: 一个只读事务、计划和该店获准的通道与生效秒。
        """
        with self._snapshot(owner, doors_only=False) as (db, plan, sources):
            selected = {key: source for key, source in sources.items() if source.shop_id == shop}
            if db is None or not selected:
                raise SourceInvalid
            yield db, plan, [(source.channel, source.effective) for source in selected.values()]
        with self._snapshot(owner, doors_only=False) as (_, current, eligible):
            if ((current.start, current.end) != (plan.start, plan.end)
                    or selected != {key: source for key, source in eligible.items() if source.shop_id == shop}):
                raise SourceInvalid

    def sources(self, owner: str) -> list[LocalSource]:
        """列出已标定且可授权的入口，隐藏内部通道、凭据和路径。

        :param owner: 当前本地组织。
        :returns: 供来源端按经营门店 ID 匹配的本机目录，名称仅供显示。
        """
        with self._snapshot(owner) as (_, _, sources):
            return [LocalSource(id=key, label=source.label, shopId=source.shop_id)
                    for key, source in sources.items()]

    def summary(self, owner: str, source: str, since: int, now: int) -> Summary:
        """读取单窗，结束事务后通过全新快照复核授权，封闭读取期间的重绑窗口。

        :param owner: 本机组织。
        :param source: 批准时保留在来源端的绑定摘要。
        :param since: 当前连续授权起点，Unix 毫秒。
        :param now: 来源端时刻，Unix 毫秒。
        :returns: 仅在来源仍匹配时交付的聚合摘要。
        """
        with self._snapshot(owner) as (db, plan, sources):
            selected = sources.get(source)
            if db is None or selected is None:
                raise SourceInvalid
            output = _read(db, plan, selected, since, now)
        with self._snapshot(owner) as (_, current, eligible):
            if (source not in eligible or eligible[source].effective != selected.effective
                    or (current.start, current.end) != (plan.start, plan.end)):
                raise SourceInvalid
        return output
