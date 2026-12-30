"""应用工厂工程格式。运行时独立验证代码边界，按版本顺序在候选 SQLite 副本上迁移。"""

import hashlib
import json
import math
import re
import shutil
import sqlite3
import time
from contextlib import closing
from pathlib import Path

PAGE = re.compile(r"[a-zA-Z][a-zA-Z0-9_-]{0,63}\.sql")
MIGRATION = re.compile(r"sqlpage/migrations/([0-9]{1,16})[_-][a-zA-Z0-9_-]{1,64}\.sql")
REFERENCE = re.compile(r"[a-f0-9]{32}")
TOKEN = re.compile(
    r"""--[^\n]*(?:\n|$)|/\*.*?\*/|'(?:''|[^'])*'|"(?:""|[^"])*"|`(?:``|[^`])*`|\[[^\]]*\]|[a-zA-Z_0-9\u0080-\U0010ffff]+|\s+|.""",
    re.DOTALL,
)
BANNED = frozenset("attach detach pragma vacuum load_extension writefile readfile eval sqlar_uncompress "
                   "writable_schema zipfile fsdir sqlpage_files sqlite_dbpage".split())
SCHEMA = frozenset("alter drop create reindex analyze trigger virtual".split())
WRITES = frozenset("insert update delete replace begin commit rollback savepoint release".split())
HELPERS = frozenset("url_encode random_string request_method version".split())
MAX_PROJECT = 512 * 1024
MAX_DB = 256 * 1024 * 1024


class Fault(ValueError):
    """可以安全转交网关的验证失败或操作错误。"""


def require(condition: object, message: str) -> None:
    """输入或状态不满足约束时立即停止，不生成可发布引用。"""
    if not condition:
        raise Fault(message)


def tokens(sql: str) -> list[str]:
    """识别 SQLite 词法边界，保留标识符与分隔符。拒绝格式模糊的输入。"""
    require("\0" not in sql and "\\'" not in sql, "SQL 包含非法字节或不支持的转义，单引号请用两个单引号。")
    result = []
    for match in TOKEN.finditer(sql):
        value = match.group()
        if value.startswith(("--", "/*")) or value.isspace():
            continue
        if value[0] in "'\"`[":
            require(len(value) > 1, "SQL 引号未闭合。")
            result.append("?" if value[0] == "'" else value[1:-1].lower())
        else:
            result.append(value.lower())
    return result


def page_is_write(name: str, sql: str) -> bool:
    """标注只允许 POST 的页面。平台独占配置、建表和本地资源，禁止在页面中执行。"""
    words = tokens(sql)
    require(words, f"{name} 不能为空。")
    write = False
    for i, word in enumerate(words):
        require(word not in SCHEMA | BANNED and not word.startswith("pragma_"),
                f"{name} 不允许 {word}，建表和改表请使用迁移文件。")
        if word == "sqlpage":
            require(words[i + 1:i + 2] == ["."] and i + 2 < len(words) and words[i + 2] in HELPERS,
                    f"{name} 使用了不支持的 SQLPage 功能。")
        if word in WRITES and not (word == "replace" and words[i + 1:i + 2] == ["("]):
            write = True
    require(not write or name != "index.sql", "首页不能有写操作，请将保存动作放到单独的 POST 页面。")
    return write


def migrations(files: dict[str, str]) -> list[str]:
    """按迁移编号排序，避免文件名长度或前导零改变执行次序。"""
    versions = {}
    for name in files:
        match = MIGRATION.fullmatch(name)
        if match:
            number = int(match[1])
            require(number not in versions, "迁移编号不能重复。")
            versions[number] = name
    return [versions[number] for number in sorted(versions)]


def manifest(files: dict[str, str], live: bool) -> dict:
    """冻结页面、迁移和写权限，摘要覆盖运行器版本与完整工程，排除试用数据。"""
    require(isinstance(files, dict) and "index.sql" in files and len(files) <= 128, "工程必须包含 index.sql，最多 128 个文件。")
    content = json.dumps(files, ensure_ascii=False, sort_keys=True, separators=(",", ":")).encode()
    require(len(content) <= MAX_PROJECT, "工程超过 512 KiB。")
    writes = []
    for name, text in files.items():
        require(isinstance(text, str) and text.strip(), "工程文件必须提供完整的 SQL 内容。")
        if PAGE.fullmatch(name):
            require(name.lower() not in {"sqlpage.sql", "404.sql"}, "文件名属于平台保留名称。")
            if page_is_write(name, text):
                writes.append(name)
        else:
            require(MIGRATION.fullmatch(name), "仅允许根目录的 .sql 页面和 sqlpage/migrations/序号_名称.sql。")
    return {"digest": hashlib.sha256(b"sqlpage-0.48.0\0" + content).hexdigest(),
            "live": live, "files": files, "writes": writes}


def managed_page(project: dict, name: str) -> bytes:
    """在同一数据库连接上先设只读保护。写入页也仅允许由网关通过 POST 调用。"""
    readonly = 0 if name in project["writes"] else 1
    return (f"PRAGMA query_only = {readonly};\n" + project["files"][name]).encode()


def execute(db: sqlite3.Connection, text: str, seed: bool = False) -> None:
    """逐条执行追加迁移或独立样例。使用 SQLite 自身的单语句约束，拒绝嵌套写入、重建及跨库访问。"""
    start = 0
    for end in [m.end() for m in re.finditer(";", text)] + [len(text)]:
        statement = text[start:end]
        if end < len(text) and not sqlite3.complete_statement(statement):
            continue
        start = end
        words = tokens(statement)
        if not words or words == [";"]:
            continue
        require(not BANNED.intersection(words) and not {"trigger", "virtual", "temp", "temporary"}.intersection(words),
                "迁移只允许本应用的普通表和索引。")
        if seed:
            require(words[0] == "insert" and not {"replace", "update", "delete"}.intersection(words),
                    "样例仅允许 INSERT。")
        else:
            require(words[:2] in (["create", "table"], ["create", "index"], ["drop", "index"])
                    or words[:3] == ["create", "unique", "index"]
                    or words[:2] == ["alter", "table"] and words[3:4] == ["add"],
                    "迁移只允许建表、增列及创建或删除索引。虚构记录请放入 seed。")
        db.execute(statement)


def open_db(path: Path, write: bool = False) -> sqlite3.Connection:
    """限制迁移、备份及试验读回的资源消耗；不开放任意 SQL 接口。"""
    db = sqlite3.connect(path.as_uri() + ("?mode=rwc" if write else "?mode=ro"), uri=True,
                         timeout=2, isolation_level=None)
    db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, 4 << 20)
    db.setlimit(sqlite3.SQLITE_LIMIT_ATTACHED, 0)
    db.setlimit(sqlite3.SQLITE_LIMIT_COMPOUND_SELECT, 128)
    db.setlimit(sqlite3.SQLITE_LIMIT_EXPR_DEPTH, 128)
    db.execute("PRAGMA trusted_schema=OFF")
    db.execute("PRAGMA foreign_keys=ON")
    db.execute("PRAGMA temp_store=MEMORY")
    end = time.monotonic() + 8
    db.set_progress_handler(lambda: int(time.monotonic() > end), 10000)
    return db


def prepare(directory: Path, project: dict, base: Path | None, previous: dict[str, str], seed: str) -> None:
    """创建不可见的新版本。只备份基线 SQLite，绝不以开发初期的库替换最新营业数据。"""
    files = project["files"]
    before, after = migrations(previous), migrations(files)
    require(before == after[:len(before)] and all(files[name] == previous[name] for name in before),
            "基线迁移不可修改或删除，请在末尾追加新迁移。")
    require(isinstance(seed, str) and len(seed.encode()) <= 65536, "样例数据超过 64 KiB。")
    source = base / "data/app.db" if base else None
    size = source.stat().st_size if source else 0
    require(size <= MAX_DB, "应用数据已达到容量上限。")
    require(shutil.disk_usage(directory).free > 2 * size + MAX_DB, "空间不足，请先检查门店设备存储。")
    database = directory / "data/app.db"
    database.parent.mkdir()
    entry = directory / "www"
    (entry / "sqlpage").mkdir(parents=True)
    # 新库初始化时只运行平台验证的迁移，SQLPage 启动时接收既有数据库和页面。
    for name in files:
        if PAGE.fullmatch(name):
            (entry / name).write_bytes(managed_page(project, name))
    config = {"unix_socket": "../data/app.sock", "database_url": "sqlite://../data/app.db?mode=rw",
              "allow_exec": False, "environment": "production" if project["live"] else "development",
              "max_database_pool_connections": 1}
    (entry / "sqlpage/sqlpage.json").write_text(json.dumps(config))
    step = "数据库"
    try:
        with closing(open_db(database, True)) as db:
            if source:
                timeout = time.monotonic() + 10

                def progress(_status: int, _remaining: int, _total: int) -> None:
                    """备份遇到长时间写锁时中止，旧版继续可用。"""
                    require(time.monotonic() < timeout, "原应用正在写入，稍后再试。")

                with closing(open_db(source)) as original:
                    original.backup(db, pages=128, progress=progress, sleep=0.05)
            db.execute(f"PRAGMA max_page_count={MAX_DB // db.execute('PRAGMA page_size').fetchone()[0]}")
            db.execute("BEGIN IMMEDIATE")
            for step in after[len(before):]:
                execute(db, files[step])
            if seed:
                step = "试用记录"
                execute(db, seed, True)
            require(not db.execute("PRAGMA foreign_key_check").fetchone(), "迁移后出现无效的数据关联。")
            require(db.execute("PRAGMA quick_check(1)").fetchone() == ("ok",), "候选数据库完整性检查未通过。")
            db.execute("COMMIT")
    except sqlite3.Error as error:
        if project["live"]:
            raise Fault("正式库升级检查未通过，原有数据保留。") from error
        raise Fault(f"{step} 执行失败：{str(error)[:512]}") from error
    (directory / "manifest.json").write_text(json.dumps(project, ensure_ascii=False), encoding="utf8")


def inspect(directory: Path, table: str | None) -> list[dict]:
    """试用库限量读回。表名按元数据精确匹配，禁止模型自由查询或查看营业行。"""
    with closing(open_db(directory / "data/app.db")) as db:
        db.row_factory = sqlite3.Row
        schema = db.execute("SELECT name, sql FROM sqlite_schema WHERE type = 'table' "
                            "AND name NOT LIKE 'sqlite_%' ORDER BY name LIMIT 128").fetchall()
        if table is None:
            return [dict(row) for row in schema]
        require(table in {row["name"] for row in schema}, "不存在该试用表。")
        quoted = table.replace('"', '""')
        rows = []
        for row in db.execute(f'SELECT * FROM "{quoted}" LIMIT 100'):
            values = {}
            for key in row.keys():
                value = row[key]
                if isinstance(value, bytes):
                    value = "[二进制]"
                elif isinstance(value, str):
                    value = value[:2048]
                elif isinstance(value, float) and not math.isfinite(value):
                    value = None
                values[key] = value
            rows.append(values)
        return rows
