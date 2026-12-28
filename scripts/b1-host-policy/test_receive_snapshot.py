"""B1 快照接收协议的离线验证，使用临时 SQLite 库检查结构升级、事务回滚和已打开的读连接。"""

from contextlib import closing
import json
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tempfile
import unittest


RECEIVER = Path(__file__).resolve().with_name("receive_snapshot.py")
EXPORTER = RECEIVER.parents[2] / "src/server/b1/host-snapshot.ts"


def build(path: Path, label: str, group: bool = False, *, legacy_tasks: bool = False) -> None:
    """从工作台导出定义生成测试库，旧版样本保留增加任务提交日期前的列。"""
    code = EXPORTER.read_text(encoding="utf-8")
    tables = code.split("const tables = {", 1)[1].split("} as const", 1)[0]
    with closing(sqlite3.connect(path)) as db, db:
        marker = 0x42314752 if group else 0x42315348
        db.execute(f"PRAGMA application_id={marker}")
        for name, columns in re.findall(r'\b(\w+): "([^"]+)"', tables):
            if legacy_tasks and name == "task_activity":
                columns = columns.removesuffix(", local_submit_date TEXT")
            if group and name != "metric_definitions":
                key = "scope_key" if name == "store_profile" else "shop_id"
                columns = f"{key} TEXT NOT NULL, {columns}"
            db.execute(f"CREATE TABLE {name} ({columns})")
        if group:
            for shop in ["a", "b"]:
                db.execute("INSERT INTO store_profile (scope_key,shop_id,shop_name,refreshed_at_utc) "
                           "VALUES ('all-stores',?,?,'2026-01-01T12:00:00.000Z')", (shop, label))
                db.execute("INSERT INTO entry_activity (shop_id,point_label) VALUES (?,?)", (shop, label))
            return
        db.execute("INSERT INTO store_profile (shop_id,shop_name,refreshed_at_utc) "
                   "VALUES ('a',?,'2026-01-01T12:00:00.000Z')", (label,))
        db.execute("INSERT INTO entry_activity (point_label) VALUES (?)", (label,))


class SnapshotTests(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.target = Path(folder.name) / "store.sqlite"
        self.incoming = Path(folder.name) / "new.sqlite"
        build(self.target, "old")
        build(self.incoming, "new")
        self.db = sqlite3.connect(self.target)
        self.addCleanup(self.db.close)

    def send(self, *, target=None, shop="a", source="one", length=None, tail=b"", ok=False, group=False, scope=None,
             receiver_args=None):
        data = self.incoming.read_bytes()
        fields = {"shopId": shop, "datasourceId": source, "bytes": len(data) if length is None else length}
        if scope:
            del fields["shopId"]
            fields["scopeKey"] = scope
        wire = json.dumps(fields, separators=(",", ":")).encode() + b"\n" + data + tail
        args = receiver_args or (["all-stores", "one", "--group"] if group else ["a", "one"])
        result = subprocess.run([sys.executable, RECEIVER, target or self.target, *args],
                                input=wire, capture_output=True, timeout=15)
        if ok:
            self.assertEqual((result.returncode, result.stdout, result.stderr), (0, b"OK\n", b""))
        else:
            self.assertNotEqual(result.returncode, 0)
            self.assertEqual((result.stdout, result.stderr), (b"", b"Snapshot rejected.\n"))

    def contents(self, name):
        self.assertEqual(self.db.execute("SELECT shop_name FROM store_profile").fetchall(), [(name,)])
        self.assertEqual(self.db.execute("SELECT point_label FROM entry_activity").fetchall(), [(name,)])

    def test_refresh_preserves_active_reader(self):
        self.db.execute("PRAGMA journal_mode=WAL")
        self.db.execute("BEGIN")
        self.contents("old")
        self.send(ok=True)
        self.contents("old")
        self.db.commit()
        self.contents("new")

    def test_task_submission_date_upgrade(self) -> None:
        """单店和跨店旧库原位升级，重放保留已提交日期和未提交空值，随后拒绝降级。"""
        for group in (False, True):
            with self.subTest(group=group):
                target = self.target.with_name(f"legacy-{group}.sqlite")
                self.incoming = self.target.with_name(f"current-{group}.sqlite")
                build(target, "old", group, legacy_tasks=True)
                build(self.incoming, "new", group)
                legacy = target.read_bytes()
                with closing(sqlite3.connect(self.incoming)) as db, db:
                    prefix = "shop_id," if group else ""
                    shop = "'a'," if group else ""
                    db.execute(f"INSERT INTO task_activity({prefix}tasks_submitted,local_submit_date) "
                               f"VALUES ({shop}1,'2026-01-01'),({shop}0,NULL)")
                args = dict(target=target, group=group, scope="all-stores" if group else None)
                with closing(sqlite3.connect(target)) as reader:
                    self.send(**args, ok=True)
                    self.send(**args, ok=True)
                    self.incoming.write_bytes(legacy)
                    self.send(**args)
                    rows = reader.execute("SELECT tasks_submitted,local_submit_date FROM task_activity ORDER BY 1")
                    self.assertEqual(rows.fetchall(), [(0, None), (1, "2026-01-01")])

    def test_task_upgrade_requires_exact_legacy_and_incoming_columns(self) -> None:
        """拒绝异型、额外列、同时变更其他表，以及双方同有非标准旧列的升级。"""
        target = self.target.with_name("legacy.sqlite")
        build(target, "old", legacy_tasks=True)
        for change in ["local_submit_date INTEGER", "local_submit_date TEXT DEFAULT 'unknown'",
                       "local_submit_date TEXT NOT NULL", "local_submit_date TEXT; ALTER TABLE coverage ADD extra TEXT",
                       "local_submit_date TEXT; ALTER TABLE task_activity ADD extra TEXT"]:
            with self.subTest(change=change):
                self.incoming.write_bytes(target.read_bytes())
                with closing(sqlite3.connect(self.incoming)) as db:
                    db.executescript("ALTER TABLE task_activity ADD " + change)
                self.send(target=target)
        with closing(sqlite3.connect(target)) as db, db:
            db.execute("ALTER TABLE task_activity RENAME COLUMN point_label TO label")
        self.incoming.write_bytes(target.read_bytes())
        with closing(sqlite3.connect(self.incoming)) as db, db:
            db.execute("ALTER TABLE task_activity ADD local_submit_date TEXT")
        self.send(target=target)

    def test_replay_same_snapshot_then_reject_delayed_upload(self):
        first = self.incoming.read_bytes()
        with closing(sqlite3.connect(self.incoming)) as db, db:
            db.execute("UPDATE store_profile SET refreshed_at_utc='2026-01-01T12:00:00.001Z', shop_name='latest'")
            db.execute("UPDATE entry_activity SET point_label='latest'")
        self.send(ok=True)
        self.send(ok=True)
        self.incoming.write_bytes(first)
        self.send()
        self.contents("latest")

    def test_failed_insert_rolls_back_profile(self) -> None:
        """用目标库的写入约束触发复制失败，验证门店资料及新增列同时回滚。"""
        with self.db:
            self.db.execute("ALTER TABLE task_activity DROP COLUMN local_submit_date")
            self.db.execute("DROP TABLE entry_activity")
            self.db.execute("CREATE TABLE entry_activity (local_date TEXT, local_hour INTEGER, "
                            "point_label TEXT CHECK(point_label='old'), entry_visits INTEGER)")
            self.db.execute("INSERT INTO entry_activity(point_label) VALUES ('old')")
        self.send()
        self.contents("old")
        self.assertNotIn("local_submit_date", [row[1] for row in self.db.execute("PRAGMA table_xinfo(task_activity)")])

    def test_no_creation_or_other_store(self):
        missing = self.target.with_name("missing.sqlite")
        self.send(target=missing)
        self.assertFalse(missing.exists())
        business = self.target.with_name("shops.sqlite")
        build(business, "unrelated")
        self.send(target=business)
        self.send(shop="b")
        self.send(source="other")
        self.db.execute("UPDATE store_profile SET shop_id='b'")
        self.db.commit()
        self.send()
        self.contents("old")

    def test_rejects_invalid_length_and_unexpected_input(self):
        self.send(length=64 * 1024 * 1024 + 1)
        self.send(length=self.incoming.stat().st_size + 1)
        self.send(tail=b"surplus")
        self.send(length=self.incoming.stat().st_size + 1, tail=b"x")
        self.incoming.write_bytes(b"broken")
        self.send()
        self.contents("old")

    def test_source_checks(self):
        original = self.incoming.read_bytes()
        for sql in ["PRAGMA application_id=0", "CREATE TABLE shops(id TEXT)",
                    "ALTER TABLE coverage ADD COLUMN extra TEXT",
                    "UPDATE store_profile SET shop_id='b'", "INSERT INTO store_profile(shop_id) VALUES ('b')"]:
            with self.subTest(sql=sql):
                self.incoming.write_bytes(original)
                with closing(sqlite3.connect(self.incoming)) as db, db:
                    db.execute(sql)
                self.send()
                self.contents("old")

    def test_group_members_scope_source_and_cutoff_are_pinned(self):
        group = self.target.with_name("group.sqlite")
        build(group, "old", group=True)
        args = dict(target=group, group=True, scope="all-stores")
        self.send(**args)  # 单店文件即使换成跨店协议仍然拒收。
        self.incoming = group.with_name("incoming-group.sqlite")
        build(self.incoming, "new", group=True)
        self.send(**args, source="other")
        self.send(target=group, group=True, scope="other")
        self.send(target=group, group=True, shop="all-stores")
        self.send(target=group, scope="all-stores")
        original = self.incoming.read_bytes()
        for sql in ["UPDATE store_profile SET scope_key='other' WHERE shop_id='b'",
                    "UPDATE entry_activity SET shop_id='other'",
                    "DELETE FROM entry_activity WHERE shop_id='b'; DELETE FROM store_profile WHERE shop_id='b'",
                    "UPDATE store_profile SET refreshed_at_utc='2026-01-01T12:00:00.001Z' WHERE shop_id='b'",
                    "UPDATE store_profile SET refreshed_at_utc='2025-12-01T12:00:00.000Z'"]:
            with self.subTest(sql=sql):
                self.incoming.write_bytes(original)
                with closing(sqlite3.connect(self.incoming)) as db, db:
                    db.executescript(sql)
                self.send(**args)
        self.incoming.write_bytes(original)
        with closing(sqlite3.connect(group)) as db:
            query = "SELECT shop_id,point_label FROM entry_activity ORDER BY shop_id"
            self.assertEqual(db.execute(query).fetchall(), [("a", "old"), ("b", "old")])
            self.send(**args, ok=True)
            self.assertEqual(db.execute(query).fetchall(), [("a", "new"), ("b", "new")])

    def test_dynamic_group_requires_explicit_owner_key_and_newer_membership(self):
        target = self.target.with_name("owner.sqlite")
        self.incoming = target.with_name("incoming-owner.sqlite")
        key = "owner-" + "a" * 32
        for path in [target, self.incoming]:
            build(path, "owner", group=True)
        self.send(target=target, scope="all-stores", receiver_args=["all-stores", "one", "--owner-group"])
        for path in [target, self.incoming]:
            with closing(sqlite3.connect(path)) as db, db:
                db.execute("UPDATE store_profile SET scope_key=?", (key,))
        args = dict(target=target, scope=key, receiver_args=[key, "one", "--owner-group"])
        initial = self.incoming.read_bytes()
        with closing(sqlite3.connect(self.incoming)) as db, db:
            db.execute("INSERT INTO store_profile(scope_key,shop_id,refreshed_at_utc) "
                       "VALUES (?,'c','2026-01-01T12:00:00.000Z')", (key,))
        self.send(**args)  # 时间相同、成员不同，不能确认到达顺序。
        with closing(sqlite3.connect(self.incoming)) as db, db:
            db.execute("UPDATE store_profile SET refreshed_at_utc='2026-01-01T12:00:00.001Z'")
        self.send(target=target, scope=key, receiver_args=[key, "one", "--group"])
        self.send(target=target, scope=key, receiver_args=[key, "one", "--group", "--owner-group"])
        self.send(**args, source="other")
        self.send(**args, ok=True)
        self.incoming.write_bytes(initial)
        self.send(**args)  # 更早的旧集合不得覆盖新结果。
        with closing(sqlite3.connect(target)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM store_profile").fetchone(), (3,))
        with closing(sqlite3.connect(self.incoming)) as db, db:
            db.execute("UPDATE store_profile SET refreshed_at_utc='2026-01-01T12:00:00.002Z'")
            db.execute("UPDATE store_profile SET scope_key=?", ("owner-" + "b" * 32,))
        self.send(**args)
        with closing(sqlite3.connect(self.incoming)) as db, db:
            db.execute("UPDATE store_profile SET scope_key=?", (key,))
        self.send(**args, ok=True)
        with closing(sqlite3.connect(target)) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM store_profile").fetchone(), (2,))


if __name__ == "__main__":
    unittest.main()
