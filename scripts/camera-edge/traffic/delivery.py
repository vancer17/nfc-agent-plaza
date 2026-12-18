"""客流补传验收接口。仅在本机回环地址交换匿名汇总，验签、门店授权和持久化确认独立于采集。"""

import hmac
import json
import math
import re
import sqlite3
from dataclasses import fields
from http.client import HTTPConnection, HTTPException
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from time import time

from .store import BOUNDS, EVENTS, QUALITY, WINDOW, Bucket, Store, identifier

_PATH = "/api/edge/v1/traffic/batches"  # 门店客流验收路由。
_LIMIT = 256 * 1024  # 单批最大字节数。
_FIELDS = frozenset(field.name for field in fields(Bucket))  # 仅接收完整传输对象。
_SCHEMA = """
-- 接收时刻由本机记录。当前修订替换同一桶，不按上传次数累计。
CREATE TABLE IF NOT EXISTS received (
    shop TEXT, gateway TEXT, channel TEXT, version TEXT, key TEXT, start INTEGER,
    revision INTEGER, body TEXT, received_at INTEGER,
    PRIMARY KEY(shop,gateway,channel,version,key,start)
);
"""


def _signature(token: str, purpose: bytes, data: bytes) -> bytes:
    """分开签名请求和确认，将响应绑定到本次发送的全部内容。"""
    if not re.fullmatch(r"[A-Za-z0-9_-]{24,128}", token):
        raise ValueError("验收密钥需为 24–128 位 URL 安全字符")
    return hmac.digest(token.encode("ascii"), purpose + data, "sha256").hex().encode("ascii")


def _number(value: object) -> bool:
    """累计量仅允许非负有限数字，JSON 布尔值不能作为计数。"""
    return type(value) in (float, int) and isinstance(value, (float, int)) and 0 <= value <= 1e12


def _validate(raw: object, channels: set[str], start: int, end: int) -> Bucket:
    """校验字段白名单、计量范围和实际计划覆盖时间，拒绝未知用途与附加追踪信息。"""
    if not isinstance(raw, dict) or raw.keys() != _FIELDS:
        raise ValueError("汇总字段不符")
    bucket = Bucket(**raw)
    if (not all(identifier(v) for v in (bucket.channel, bucket.version, bucket.key, bucket.kind))
            or bucket.kind not in EVENTS or not isinstance(bucket.histogram, list)
            or len(bucket.histogram) != len(BOUNDS) + 1
            or not isinstance(bucket.quality, dict) or not isinstance(bucket.counts, dict)
            or bucket.quality.keys() - QUALITY or bucket.counts.keys() - set(EVENTS[bucket.kind])):
        raise ValueError("汇总内容不符")
    integers = (bucket.start, bucket.first, bucket.until, bucket.revision, bucket.planned_seconds,
                bucket.supplied_seconds, bucket.peak, *bucket.counts.values(), *bucket.quality.values(),
                *bucket.histogram)
    if (any(type(n) is not int or not 0 <= n <= 10**12 for n in integers)
            or not all(_number(n) for n in (bucket.valid_seconds, bucket.person_seconds,
                                            bucket.estimated_seconds, bucket.duration))
            or not bucket.revision or bucket.start % WINDOW
            or not bucket.start <= bucket.first < bucket.until <= bucket.start + WINDOW
            or not 0 < bucket.planned_seconds <= bucket.until - bucket.first
            or max(bucket.supplied_seconds, bucket.valid_seconds) > bucket.planned_seconds
            or sum(bucket.histogram) != bucket.counts.get("dwell", 0) + bucket.counts.get("visible", 0)):
        raise ValueError("汇总计量范围无效")
    if bucket.channel not in channels or not start <= bucket.first < bucket.until <= end:
        raise PermissionError("超出授权通道或时间范围")
    return bucket


def _commit(path: Path, shop: str, gateway: str, batch: list[Bucket], now: int) -> None:
    """整批持久化，旧修订跳过，同号异文触发整笔回滚。"""
    db = sqlite3.connect(path, timeout=1)
    try:
        with db:
            db.execute("PRAGMA synchronous=FULL")
            db.execute("BEGIN IMMEDIATE")
            for bucket in batch:
                key = shop, gateway, *bucket.identity()
                before = db.execute("SELECT revision,body FROM received WHERE shop=? AND gateway=? AND "
                                    "channel=? AND version=? AND key=? AND start=?", key).fetchone()
                body = json.dumps(vars(bucket), sort_keys=True, allow_nan=False)
                if before and before[0] == bucket.revision and before[1] != body:
                    raise FileExistsError("同修订内容冲突")
                if not before or before[0] < bucket.revision:
                    db.execute("INSERT OR REPLACE INTO received VALUES(?,?,?,?,?,?,?,?,?)",
                               (*key, bucket.revision, body, now))
    finally:
        db.close()


def receiver(path: Path, token: str, shop: str, gateway: str, channels: set[str],
             start: int, end: int, port: int = 0, *, observed_end: int | None = None) -> HTTPServer:
    """授予接收窗口 [start,end)，补传宽限期不能扩大原观测窗口 [start,observed_end)。"""
    cutoff = end if observed_end is None else observed_end
    if (not channels or not all(identifier(s) for s in (shop, gateway, *channels))
            or type(start) is not int or type(end) is not int or type(cutoff) is not int
            or not 0 <= start < min(cutoff, end)):
        raise ValueError("验收授权参数无效")
    _signature(token, b"", b"")
    channels = set(channels)
    db = sqlite3.connect(path)
    try:
        db.execute("PRAGMA journal_mode=WAL")
        db.executescript(_SCHEMA)
    finally:
        db.close()

    class Handler(BaseHTTPRequestHandler):
        """有限长度请求，拒绝跨门店、越权和过期的消息。"""

        timeout = 2.0  # 每次套接字读写等待上限。

        def log_message(self, format: str, *args: object) -> None:
            """避免将自由格式的请求行写入日志，结果由发送方统计。"""

        def do_POST(self) -> None:
            """持久化后才签发整批摘要，任何失败均不给发送方确认。"""
            try:
                if self.path != _PATH:
                    self.send_error(404)
                    return
                length = int(self.headers.get("Content-Length", "0"))
                if not 0 < length <= _LIMIT or "Transfer-Encoding" in self.headers:
                    raise ValueError("批次长度无效")
                data = self.rfile.read(length)
                signature = self.headers.get("X-Traffic-Signature", "").encode("ascii")
                now = math.floor(time())
                if (len(data) != length or not start <= now < end
                        or not hmac.compare_digest(signature, _signature(token, b"post:", data))):
                    raise PermissionError("验签失败")
                doc = json.loads(data)
                if (not isinstance(doc, dict) or doc.keys() != {"shop", "gateway", "purpose", "buckets"}
                        or doc["shop"] != shop or doc["gateway"] != gateway or doc["purpose"] != "traffic"):
                    raise PermissionError("设备凭据与门店或用途不符")
                if not isinstance(doc["buckets"], list) or not 1 <= len(doc["buckets"]) <= 64:
                    raise ValueError("批大小无效")
                batch = [_validate(item, channels, start, min(now + 1, cutoff, end)) for item in doc["buckets"]]
                _commit(path, shop, gateway, batch, now)
            except PermissionError:
                self.send_error(403)
                return
            except FileExistsError:
                self.send_error(409)
                return
            except (ValueError, RecursionError):
                self.send_error(400)
                return
            except sqlite3.Error:
                self.send_error(503)
                return
            ack = _signature(token, b"ack:", data)
            self.send_response(200)
            self.send_header("Content-Length", str(len(ack)))
            self.end_headers()
            self.wfile.write(ack)

    return HTTPServer(("127.0.0.1", port), Handler)


def send(store: Store, port: int, token: str, limit: int = 32) -> int:
    """一次发送有界批次。连接失败、验签失败或修订冲突均保留原队列。"""
    batch = store.batch(limit)
    if not batch:
        return 0
    data = json.dumps({"shop": store.shop, "gateway": store.gateway, "purpose": "traffic",
                       "buckets": [vars(item) for item in batch]}, allow_nan=False).encode("ascii")
    signature = _signature(token, b"post:", data)
    client = HTTPConnection("127.0.0.1", port, timeout=3)
    try:
        client.request("POST", _PATH, body=data, headers={
            "Content-Type": "application/json", "X-Traffic-Signature": signature.decode("ascii"),
        })
        response = client.getresponse()
        if response.status != 200:
            raise ValueError(f"验收端拒绝补传，HTTP {response.status}")
        if not hmac.compare_digest(response.read(65), _signature(token, b"ack:", data)):
            raise ValueError("补传确认不符")
    except HTTPException as error:
        raise OSError("验收端响应无效") from error
    finally:
        client.close()
    return store.acknowledge(batch)
