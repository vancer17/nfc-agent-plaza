"""B1 异机快照接收器。按固定的门店或经营者范围校验来件，在同一事务内升级并刷新分析库。"""

from __future__ import annotations

import json
from contextlib import closing
from datetime import datetime
from pathlib import Path
import re
import sqlite3
import sys
import tempfile


# 与 src/server/b1/host-snapshot.ts 的单店导出一致。
APPLICATION_ID = 0x42315348
GROUP_APPLICATION_ID = 0x42314752
TABLES = (
    "store_profile", "entry_activity", "zone_occupancy_5m", "entrance_flow_5m",
    "feedback_activity", "member_activity", "task_activity", "merchant_measures",
    "photo_inventory", "coverage", "metric_definitions",
)
MAX_BYTES = 64 * 1024 * 1024


def require(condition):
    if not condition:
        raise ValueError("invalid snapshot")


def receive(stream, path, scope, datasource, group=False):
    line = stream.readline(4097)
    require(len(line) <= 4096 and line.endswith(b"\n"))
    header = json.loads(line.decode("utf-8"))
    key = "scopeKey" if group else "shopId"
    require(isinstance(header, dict) and set(header) == {key, "datasourceId", "bytes"})
    require(header[key] == scope and header["datasourceId"] == datasource)
    remaining = header["bytes"]
    require(type(remaining) is int and 0 < remaining <= MAX_BYTES)
    with path.open("xb") as dest:
        while remaining:
            chunk = stream.read(min(remaining, 65536))
            require(chunk)
            dest.write(chunk)
            remaining -= len(chunk)
    require(not stream.read(1))


def verify(db: sqlite3.Connection, schema: str, scope: str,
           group: bool = False) -> tuple[dict[str, list[tuple]], list[tuple[str]]]:
    """核对指定库的结构和门店范围，返回每张表的列信息及按标识排序的成员。"""
    # 库和表的标识符只取自本文件的固定常量。
    marker = GROUP_APPLICATION_ID if group else APPLICATION_ID
    require(db.execute(f"PRAGMA {schema}.application_id").fetchone() == (marker,))
    objects = db.execute(f"SELECT type, name, sql FROM {schema}.sqlite_master").fetchall()
    tables = set()
    for kind, name, sql in objects:
        if kind == "index" and sql is None:
            continue
        require(kind == "table" and sql.upper().startswith("CREATE TABLE "))
        tables.add(name)
    require(tables == set(TABLES))
    require(db.execute(f"PRAGMA {schema}.quick_check").fetchall() == [("ok",)])
    members = db.execute(f"SELECT shop_id FROM {schema}.store_profile ORDER BY shop_id").fetchall()
    if group:
        require(members and all(isinstance(shop, str) and shop.strip() for shop, in members))
        require(db.execute(f"SELECT DISTINCT scope_key FROM {schema}.store_profile").fetchall() == [(scope,)])
        for table in TABLES:
            if table in ("store_profile", "metric_definitions"):
                continue
            require(not db.execute(
                f"SELECT 1 FROM {schema}.{table} t WHERE NOT EXISTS "
                f"(SELECT 1 FROM {schema}.store_profile s WHERE s.shop_id=t.shop_id) LIMIT 1"
            ).fetchone())
    else:
        require(members == [(scope,)])
    columns = {name: db.execute(f"PRAGMA {schema}.table_xinfo({name})").fetchall() for name in TABLES}
    return columns, members


def cutoff(db, schema):
    values = db.execute(f"SELECT DISTINCT refreshed_at_utc FROM {schema}.store_profile LIMIT 2").fetchall()
    require(len(values) == 1)
    value = values[0][0]
    require(isinstance(value, str) and len(value) == 24)
    return datetime.strptime(value, "%Y-%m-%dT%H:%M:%S.%fZ")


def upgrade_tasks(db: sqlite3.Connection, group: bool, current: list[tuple], incoming: list[tuple]) -> list[tuple]:
    """仅为旧版任务汇总追加可空提交日，返回升级后实测列。全部已注册目标库升级后可移除此兼容路径。"""
    fields = [("local_start_date", "TEXT"), ("point_label", "TEXT"), ("entry_origin", "TEXT"),
              ("tasks_started", "INTEGER"), ("tasks_submitted", "INTEGER")]
    if group:
        fields.insert(0, ("shop_id", "TEXT"))
    # table_xinfo 依次给出序号、名称、类型、非空约束、默认值、主键位置和隐藏标记。
    legacy = [(i, name, kind, int(name == "shop_id"), None, 0, 0) for i, (name, kind) in enumerate(fields)]
    require(current == legacy)
    require(incoming == legacy + [(len(legacy), "local_submit_date", "TEXT", 0, None, 0, 0)])
    db.execute("ALTER TABLE main.task_activity ADD COLUMN local_submit_date TEXT")
    return db.execute("PRAGMA main.table_xinfo(task_activity)").fetchall()


def refresh(target: Path, incoming: Path, scope: str, group: bool = False, owner_group: bool = False) -> None:
    """校验来源、成员与时序，确保目标库结构变更和快照数据一并提交或回滚。"""
    if owner_group:
        require(group and re.fullmatch(r"owner-[0-9a-f]{32}", scope))
    # 保留 DataBridge 已打开的文件及其权限。校验与更新共用同一写事务。
    with closing(sqlite3.connect(target.as_uri() + "?mode=rw", uri=True, timeout=10)) as db:
        db.execute("PRAGMA trusted_schema=OFF")
        db.execute("ATTACH DATABASE ? AS incoming", (incoming.as_uri() + "?mode=ro&immutable=1",))
        with db:
            db.execute("BEGIN IMMEDIATE")
            pages = db.execute("PRAGMA incoming.page_count").fetchone()[0]
            page_size = db.execute("PRAGMA incoming.page_size").fetchone()[0]
            require(incoming.stat().st_size == pages * page_size)
            current_columns, current_members = verify(db, "main", scope, group)
            incoming_columns, incoming_members = verify(db, "incoming", scope, group)
            # 导出端写入固定格式的 UTC 时间。并发到达时防止上一次导出覆盖更新的结果。
            previous, updated = cutoff(db, "main"), cutoff(db, "incoming")
            if incoming_members != current_members:
                require(owner_group and updated > previous)
            else:
                require(updated >= previous)
            if current_columns != incoming_columns:
                changed = [name for name in TABLES if current_columns[name] != incoming_columns[name]]
                require(changed == ["task_activity"])
                current_columns["task_activity"] = upgrade_tasks(
                    db, group, current_columns["task_activity"], incoming_columns["task_activity"])
                require(current_columns == incoming_columns)
            for table in TABLES:
                db.execute(f"DELETE FROM main.{table}")
                db.execute(f"INSERT INTO main.{table} SELECT * FROM incoming.{table}")


def main():
    try:
        filename, scope, datasource, *options = sys.argv[1:]
        require(options in ([], ["--group"], ["--owner-group"]))
        group = bool(options)
        target = Path(filename)
        require(scope.strip() and datasource.strip() and target.is_absolute())
        require(target.name != "shops.sqlite" and not target.is_symlink() and target.is_file())
        with tempfile.TemporaryDirectory(prefix="b1-snapshot-") as directory:
            incoming = Path(directory).resolve() / "incoming.sqlite"
            receive(sys.stdin.buffer, incoming, scope, datasource, group)
            refresh(target, incoming, scope, group, owner_group=options == ["--owner-group"])
    except Exception:
        print("Snapshot rejected.", file=sys.stderr)
        return 1
    print("OK")
    return 0


if __name__ == "__main__":
    sys.exit(main())
