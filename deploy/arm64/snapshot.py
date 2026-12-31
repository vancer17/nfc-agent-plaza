#!/usr/bin/env python3
"""在开发机复制可独立恢复的业务快照。目标必须是新目录，日志只输出数量。"""
import argparse
import contextlib
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import time
import uuid

ROOT = Path("/var/lib/nfc-agent-plaza")
CONF = Path("/etc/nfc-agent-plaza")
DBS = ("shop-data/shops.sqlite", "shop-data/monitor/traffic.sqlite", "a2-data/library.sqlite")
FILES = (
    "shop-data", "a2-data", "b1-threads", "app-factory/sql-data", "app-factory/web.env",
    "runtime", "models", "lianjing/storage", "generated/web.env", "generated/web.yaml",
    "generated/b1-worker.env", "generated/b1-worker.json", "generated/lianjing-server.env",
    "generated/postgres.env", "c1-engine/worker.env",
)
PG = ["docker", "exec", "nfc-agent-plaza-lianjing-db-1"]
LOCKS = {"c1.lock", "owner.lock", ".sqlite-maintenance.lock"}


def ensure_idle(shops, library):
    """有未完成工作时不复制队列，避免两台设备重复执行。"""
    now = int(time.time() * 1000)
    for conn, table, clause in (
        (shops, "b1_runs", "status in ('running','accepted','stopping')"),
        (shops, "b1_note_jobs", f"status='running' and lease>{now}"),
        (shops, "b2_reply_tasks", "json_type(payload,'$.run')='object'"),
        (shops, "factory_apps", f"state='queued' or lease_until>{now} or write_until>{now}"),
        (shops, "a5_calls", f"generating_until>{now}"),
        (library, "c1_turns", "status in ('queued','running')"),
        (library, "a2_generations", "status not in ('succeeded','failed','cancelled','canceled')"),
        (library, "a2_cutout_jobs", "status not in ('succeeded','failed','cancelled','canceled')"),
    ):
        if conn.execute(f"SELECT 1 FROM {table} WHERE {clause} LIMIT 1").fetchone():
            raise RuntimeError(f"{table} 有进行中的任务")


def copy_item(src, dest):
    """不跟随符号链接，不带走进程锁、套接字及 WAL 旁路文件。"""
    if src.is_symlink():
        raise ValueError("快照不接受符号链接")
    if src.is_dir():
        dest.mkdir(parents=True, exist_ok=True)
        for child in src.iterdir():
            copy_item(child, dest / child.name)
    elif src.is_file() and src.name not in LOCKS and not src.name.endswith(("-wal", "-shm", "-journal")):
        dest.parent.mkdir(parents=True, exist_ok=True)
        if src.suffix == ".sqlite":
            with contextlib.closing(sqlite3.connect(src.as_uri() + "?mode=ro", uri=True)) as active:
                with contextlib.closing(sqlite3.connect(dest)) as backup:
                    active.backup(backup)
        else:
            # 无活动写入的 OCC 工程与回执按字节保留，不能改写数据库文件头。
            if src.suffix == ".sqlite3" and Path(str(src) + "-wal").exists():
                raise RuntimeError("剪辑工程仍有 WAL，请在工程关闭后重新取快照")
            shutil.copy2(src, dest)


def adapt_monitor(out):
    """只改副本的绑定地址和局域网发现标识，不改摄像头地址、业务主键或访问密钥。"""
    for name in ("etc/config/plaza.yaml", "data/generated/web.yaml",
                 "data/runtime/lan/mediamtx.json", "data/runtime/onvif/devices.json"):
        path = out / name
        source = path.read_text()
        if source.count("192.168.10.39") != 1:
            raise ValueError("开发机监控地址已变化")
        path.write_text(source.replace("192.168.10.39", "192.168.10.84"))
    private = out / "etc/secrets/monitor/state/identity.json"
    public = out / "data/runtime/onvif/devices.json"
    identity, runtime = json.loads(private.read_text()), json.loads(public.read_text())
    for device in runtime["devices"]:
        channel = identity["channels"][device["camera"]]
        if channel["uuid"] != device["uuid"]:
            raise ValueError("ONVIF 标识与配置不同步")
        device["uuid"] = channel["uuid"] = str(uuid.uuid5(uuid.UUID(device["uuid"]), "plaza-q1"))
    private.write_text(json.dumps(identity))
    public.write_text(json.dumps(runtime))


def inventory(data):
    """对快照内所有 SQLite 验证完整性、外键及逐表行数，返回私有核对清单。"""
    result = {}
    for path in sorted(data.rglob("*")):
        if path.suffix not in {".sqlite", ".sqlite3"} or not path.is_file():
            continue
        with contextlib.closing(sqlite3.connect(path.as_uri() + "?immutable=1", uri=True)) as db:
            if db.execute("PRAGMA integrity_check").fetchall() != [("ok",)] or db.execute("PRAGMA foreign_key_check").fetchone():
                raise RuntimeError("SQLite 完整性或外键检查失败")
            tables = [r[0] for r in db.execute("SELECT name FROM sqlite_schema WHERE type='table'")]
            result[str(path.relative_to(data))] = {
                name: db.execute('SELECT count(*) FROM "' + name.replace('"', '""') + '"').fetchone()[0]
                for name in tables
            }
    return result


def export_pg(out):
    """让统计与 pg_dump 共享同一快照，否则后台清理已完成任务也会造成行数差异。"""
    sql = Path(__file__).with_name("pg-counts.sql").read_text()
    start, counts = sql.split("READ ONLY;", 1)
    psql = ["docker", "exec", "-i", PG[-1], "psql", "-XqAt", "-v", "ON_ERROR_STOP=1", "-U", "postgres", "-d", "nfc_lianjing"]
    with subprocess.Popen(psql, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True) as process:
        process.stdin.write(start + "READ ONLY; SELECT pg_export_snapshot();\n")
        process.stdin.flush()
        token = process.stdout.readline().strip()
        if not token:
            raise RuntimeError("无法取得 PostgreSQL 快照")
        with (out / "lianjing.dump").open("wb") as target:
            subprocess.run(PG + ["pg_dump", "-Fc", "--snapshot", token, "-U", "postgres", "nfc_lianjing"],
                           stdout=target, check=True)
        rows, _ = process.communicate(counts)
        if process.returncode or not rows:
            raise RuntimeError("无法核对 PostgreSQL 表")
        (out / "pg-counts.txt").write_text(rows)


def snapshot(out):
    """仅在本地生成快照期间持写锁。源服务仍可读，网络传输和校验在释放锁之后进行。"""
    os.umask(0o077)
    out.mkdir(mode=0o700)
    with contextlib.ExitStack() as stack:
        for lock in (".deploy.lock", "a5-web-deploy.lock"):
            fcntl.flock(stack.enter_context((ROOT / lock).open()), fcntl.LOCK_EX | fcntl.LOCK_NB)
        connections = []
        for db in DBS:
            conn = stack.enter_context(contextlib.closing(sqlite3.connect((ROOT / db).as_uri() + "?mode=rw", uri=True, timeout=2)))
            conn.execute("BEGIN IMMEDIATE")
            connections.append(conn)
        ensure_idle(connections[0], connections[2])
        check = "SELECT count(*) FROM river_job WHERE state IN ('running','available','retryable','scheduled','pending')"
        if subprocess.check_output(PG + ["psql", "-U", "postgres", "-d", "nfc_lianjing", "-Atc", check]).strip() != b"0":
            raise RuntimeError("连镜有待执行任务")
        (out / "epoch").write_text(str(int(time.time())))
        export_pg(out)
        for name in FILES:
            copy_item(ROOT / name, out / "data" / name)
        for name in ("config/plaza.yaml", "secrets/monitor"):
            copy_item(CONF / name, out / "etc" / name)
    adapt_monitor(out)
    counts = inventory(out / "data")
    (out / "inventory.json").write_text(json.dumps(counts, sort_keys=True))
    with (out / "SHA256SUMS").open("w") as manifest:
        for file in sorted(out.rglob("*")):
            if file.is_file() and file != out / "SHA256SUMS":
                with file.open("rb") as stream:
                    checksum = hashlib.file_digest(stream, "sha256").hexdigest()
                print(checksum, " " + str(file.relative_to(out)), file=manifest)
    print(f"{len(counts)} 个 SQLite 通过完整性和外键校验")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    snapshot(parser.parse_args().output.resolve())
