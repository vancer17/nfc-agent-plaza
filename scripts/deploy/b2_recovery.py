"""将门店库备份或恢复到独占的新目录，只从副本导出 B2 未完成任务清单。"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import sqlite3
from collections.abc import Iterator
from contextlib import closing
from datetime import datetime
from pathlib import Path
from uuid import UUID

from scripts.deploy.migrate_from_systemd import MigrationError, backup_sqlite


def _check_paths(source: Path, output: Path) -> None:
    """禁止经链接读写或把恢复副本混入来源目录，主库与旁路日志必须保持原有文件名。"""
    if any(path.is_symlink() for path in (source, *source.parents, output, *output.parents)):
        raise MigrationError("来源或目标路径不能含符号链接")
    if source.resolve().parent in output.resolve().parents:
        raise MigrationError("目标必须在来源目录之外")
    if not source.is_file():
        raise MigrationError("来源必须是门店数据库文件")
    for suffix in ("", "-wal", "-journal", "-shm"):
        path = source.with_name(source.name + suffix)
        if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_nlink != 1)):
            raise MigrationError("数据库或旁路日志不能使用链接或特殊文件")


def _check_batches(db: sqlite3.Connection) -> None:
    """从未结束的批次项反查任务，发现孤立记录、跨店混批或已失配的调度关系就中止。"""
    if db.execute("""
        SELECT 1 FROM b2_draft_batch_items b LEFT JOIN b2_reply_tasks t ON t.id=b.task
        WHERE b.outcome IS NULL AND (
          t.id IS NULL OR json_extract(t.payload,'$.mode') IS NOT 'feedback'
          OR json_extract(t.payload,'$.automation.batchId') IS NOT b.batch
          OR EXISTS (
            SELECT 1 FROM b2_draft_batch_items i JOIN b2_reply_tasks other ON other.id=i.task
            WHERE i.batch=b.batch AND (other.shop<>t.shop OR other.owner<>t.owner)
          )
        ) LIMIT 1
    """).fetchone():
        raise MigrationError("未完成批次与任务归属不一致")


def _pending(db: sqlite3.Connection) -> Iterator[dict[str, int | str | None]]:
    """只提取原库已有的请求、执行及调度字段，保留失败待重试的请求，不推断到期或重试资格。"""
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")}
    if "shops" not in tables or db.execute("""
        SELECT 1 FROM shops WHERE id IS NULL OR typeof(owner) NOT IN ('null','text')
          OR json_type(config) IS NOT 'object' LIMIT 1
    """).fetchone():
        raise MigrationError("门店数据无效")
    has_batches = "b2_draft_batch_items" in tables
    if has_batches:
        _check_batches(db)
    if "b2_reply_tasks" not in tables:
        return

    # 多路径提取保留 JSON 原类型，不把正文、账号、门店设置或错误详情送出 SQLite。
    rows = db.execute("""
        SELECT t.id, json_extract(t.payload, '$.revision', '$.draftVersion', '$.automation.batchId',
          '$.request.id', '$.run.id', '$.run.startedAt', '$.automation.attempts', '$.automation.nextAt'),
          json_extract(t.payload,'$.request') IS NOT NULL AS requested,
          json_extract(t.payload,'$.run') IS NOT NULL AS running,
          json_extract(t.payload,'$.automation') IS NOT NULL AS scheduled,
          s.owner=t.owner AND json_extract(t.payload,'$.id')=t.id
            AND json_extract(t.payload,'$.shopId')=t.shop AND json_extract(t.payload,'$.review.shopId')=t.shop
            AND json_extract(t.payload,'$.review.sourceKind') IN ('internal_feedback','platform_review')
            AND t.source_key='feedback:'||json_extract(t.payload,'$.review.id') AS linked
        FROM b2_reply_tasks t LEFT JOIN shops s ON s.id=t.shop
        WHERE json_extract(t.payload,'$.mode')='feedback' AND (requested OR running OR scheduled)
        ORDER BY t.id
    """)
    for task, raw, requested, running, scheduled, linked in rows:
        revision, draft, batch, request, run, started, attempts, next_at = json.loads(raw)
        if not linked:
            raise MigrationError("未完成任务与门店或反馈归属不一致")
        if batch is not None and (not has_batches or not db.execute("""
            SELECT 1 FROM b2_draft_batch_items WHERE task=? AND batch=? AND outcome IS NULL
        """, (task, batch)).fetchone()):
            raise MigrationError("调度任务缺少对应的未完成批次")
        # 编号和时间由服务端生成。损坏的字段可能含任意明文，不能原样写入清单。
        for value in (task, batch, request, run):
            if value is not None and (not isinstance(value, str) or str(UUID(value)) != value):
                raise MigrationError("未完成任务编号无效")
        if requested != (request is not None) or running != (run is not None):
            raise MigrationError("未完成任务缺少请求或运行编号")
        if running:
            if not isinstance(started, str):
                raise MigrationError("执行开始时间无效")
            datetime.strptime(started, "%Y-%m-%dT%H:%M:%S.%fZ" if "." in started else "%Y-%m-%dT%H:%M:%SZ")
        numbers = (revision, draft, attempts, next_at) if scheduled else (revision, draft)
        if any(type(value) is not int or value < 0 for value in numbers) or revision == 0:
            raise MigrationError("未完成任务的版本或调度字段无效")
        yield {
            "taskId": task, "revision": revision, "draftVersion": draft, "batchId": batch, "requestId": request,
            "runId": run, "startedAt": started, "attempts": attempts, "nextAt": next_at,
        }


def _copy(source: Path, output: Path) -> int:
    """独占创建私有目录。只读打开已合并 WAL 的完整副本，校验或写入失败时清除本次产物。"""
    _check_paths(source, output)
    output.mkdir(mode=0o700)
    try:
        target = output / "shops.sqlite"
        target.touch(mode=0o600, exist_ok=False)
        backup_sqlite(source, target)
        count = 0
        with closing(sqlite3.connect(target.as_uri() + "?mode=ro&immutable=1", uri=True)) as db:
            fd = os.open(output / "pending.jsonl", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            with os.fdopen(fd, "w", encoding="utf-8") as report:
                for item in _pending(db):
                    report.write(json.dumps(item) + "\n")
                    count += 1
        return count
    except BaseException:
        shutil.rmtree(output)
        raise


def main(argv: list[str] | None = None) -> None:
    """命令行只报告未完成任务数或固定错误原因，不输出来源路径、数据库内容和运行标识。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", type=Path, required=True, help="只读的门店库或已有备份")
    parser.add_argument("--output", type=Path, required=True, help="来源目录外尚不存在的私有目录")
    args = parser.parse_args(argv)
    try:
        count = _copy(args.source.absolute(), args.output.absolute())
    except MigrationError as error:
        raise SystemExit(str(error)) from None
    except (OSError, sqlite3.Error, ValueError, RecursionError) as error:
        raise SystemExit(f"门店库复制失败（{type(error).__name__}），请核对库结构、数据格式及目录权限。") from None
    print(json.dumps({"pending": count}))


if __name__ == "__main__":
    main()
