"""门店客流汇总库。按门店、来源、机位、码流与规则修订隔离，绝不写入画面或临时编号。"""

import sqlite3
from collections.abc import Iterator
from pathlib import Path

from .business import DAY_SECONDS, Business, day_start, period_start
from .contracts import Event

__all__ = ["Store", "buckets", "day_start"]


def buckets(events: list[Event]) -> Iterator[tuple[int, str, str, float]]:
    """用独立的事件类型隔离旧区域汇总，保留门线原口径，不重写旧桶或标定。"""
    for event in events:
        start = period_start(event.at)
        kind = event.kind
        if kind in ("enter", "dwell", "cut"):
            kind = "roi2." + kind
        yield start, event.key, kind, event.seconds
        if event.estimated:
            yield start, event.key, "roi2.estimated", event.estimated


class Store:
    """每路单独持有一个 SQLite 连接，由分析线程顺序使用。"""

    def __init__(
        self,
        path: Path,
        shop: str,
        camera: str,
        source: str,
        revision: int,
        quality: str,
        *,
        areas: tuple[str, ...] = (),
        entrance: bool = False,
        at: float = 0.0,
    ) -> None:
        """创建按事件类型聚合的本地账本，同一次规则修订可跨进程重启恢复。"""
        self._committed: tuple[float, bool] | None = None
        self._identity = (shop, camera, source, revision, quality)
        path.parent.mkdir(parents=True, exist_ok=True)
        self._db = sqlite3.connect(path, timeout=2.0)
        try:
            self._db.execute("PRAGMA journal_mode=WAL")
            self._db.execute("""
                CREATE TABLE IF NOT EXISTS traffic_buckets (
                    shop TEXT NOT NULL, camera TEXT NOT NULL, source TEXT NOT NULL,
                    revision INTEGER NOT NULL, quality TEXT NOT NULL, start INTEGER NOT NULL,
                    area TEXT NOT NULL, kind TEXT NOT NULL, total INTEGER NOT NULL, seconds REAL NOT NULL,
                    PRIMARY KEY (shop, camera, source, revision, quality, start, area, kind)
                ) WITHOUT ROWID
            """)
            self.business = Business(self._db, self._identity, areas, entrance, at)
        except (ValueError, sqlite3.Error):
            self._db.close()
            raise

    def record(
        self,
        events: list[Event],
        *,
        at: float,
        closing: bool = False,
        flush: bool = False,
    ) -> bool:
        """每个采集代次按源时刻单调提交，允许同帧多人同时入账，关闭收尾单列。"""
        batch = (at, closing)
        if self._committed is not None and batch <= self._committed:
            return False
        if not events and not closing and not flush:
            self._committed = batch
            return True
        with self._db:
            self._db.executemany(
                """
                INSERT INTO traffic_buckets VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                ON CONFLICT DO UPDATE SET total=total+1, seconds=seconds+excluded.seconds
            """,
                ((*self._identity, *row) for row in buckets(events)),
            )

            self.business.write(events)
        self.business.committed(at, closing)
        # 只在提交成功后推进。重连时引擎重新创建，不恢复或重放旧轨迹。
        self._committed = batch
        return True

    def totals(self, day: int) -> dict[tuple[str, str], tuple[int, float]]:
        """从持久结果按统计区和事件类型读取本营业日累计次数及完成时长。"""
        rows = self._db.execute(
            """
            SELECT area, kind, sum(total), sum(seconds) FROM traffic_buckets
            WHERE shop=? AND camera=? AND source=? AND revision=? AND quality=? AND start>=? AND start<?
            GROUP BY area,kind
        """,
            (*self._identity, day, day + DAY_SECONDS),
        )
        return {(area, kind): (count, seconds) for area, kind, count, seconds in rows}

    def close(self) -> None:
        """释放本机位的数据库句柄，不影响其他通道。"""
        self._db.close()
