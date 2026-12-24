"""门店客流汇总库。按门店、来源、机位、码流与规则修订隔离，绝不写入画面或临时编号。"""

import sqlite3
from math import floor
from pathlib import Path

from .contracts import Event

_PERIOD = 300  # 事件按发生时间分到五分钟桶，跨桶停留归到完成时刻。
_OFFSET = 8 * 3600  # 经营统计按北京时间自然日归零。
_DAY = 86400  # 上海时区当前固定偏移，不依赖运行机器的时区数据库。


def day_start(at: float) -> int:
    """返回事件所属营业日的 UTC 起点秒数。"""
    return floor((at + _OFFSET) / _DAY) * _DAY - _OFFSET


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
    ) -> None:
        """创建按事件类型聚合的本地账本，同一次规则修订可跨进程重启恢复。"""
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
        except sqlite3.Error:
            self._db.close()
            raise

    def record(self, events: list[Event]) -> None:
        """按发生时间在同一事务内累加已确认事件，不保存支持该事件的轨迹。"""
        if not events:
            return
        with self._db:
            self._db.executemany(
                """
                INSERT INTO traffic_buckets VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
                ON CONFLICT DO UPDATE SET total=total+1, seconds=seconds+excluded.seconds
            """,
                (
                    (
                        *self._identity,
                        floor(event.at / _PERIOD) * _PERIOD,
                        event.key,
                        event.kind,
                        event.seconds,
                    )
                    for event in events
                ),
            )

    def totals(self, day: int) -> dict[tuple[str, str], tuple[int, float]]:
        """从持久结果按统计区和事件类型读取本营业日累计次数及完成时长。"""
        rows = self._db.execute(
            """
            SELECT area, kind, sum(total), sum(seconds) FROM traffic_buckets
            WHERE shop=? AND camera=? AND source=? AND revision=? AND quality=? AND start>=? AND start<?
            GROUP BY area,kind
        """,
            (*self._identity, day, day + _DAY),
        )
        return {(area, kind): (count, seconds) for area, kind, count, seconds in rows}

    def close(self) -> None:
        """释放本机位的数据库句柄，不影响其他通道。"""
        self._db.close()
