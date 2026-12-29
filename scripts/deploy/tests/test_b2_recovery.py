"""只在临时目录操作合成门店库，验证 B2 一致性副本、恢复清单与非覆盖边界。"""

from __future__ import annotations

import io
import json
import os
import shutil
import sqlite3
import stat
import subprocess
import sys
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch
from uuid import uuid4

from scripts.deploy.b2_recovery import main


class RecoveryTests(unittest.TestCase):
    """用真实 SQLite 主库和未检查点的 WAL 核对成功及失败路径。"""

    def setUp(self) -> None:
        """先固定不含 B2 的主库，再让本轮新增任务只存在于 WAL。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.source = self.root / "live" / "shops.sqlite"
        self.source.parent.mkdir()
        self.output = self.root / "private"
        self.db = sqlite3.connect(self.source, isolation_level=None)
        self.addCleanup(self.db.close)
        self.db.executescript("""
            PRAGMA journal_mode=WAL;
            PRAGMA wal_autocheckpoint=0;
            CREATE TABLE shops(id TEXT PRIMARY KEY, owner TEXT, config TEXT NOT NULL);
            INSERT INTO shops VALUES ('shop','private-owner','{"name":"private-shop"}');
            PRAGMA wal_checkpoint(TRUNCATE);
        """)

    def _enable(self) -> None:
        """创建任务和批次关系，不依赖真实门店、服务或模型。"""
        self.db.executescript("""
            CREATE TABLE b2_reply_tasks(id TEXT PRIMARY KEY,owner TEXT,shop TEXT,source_key TEXT,payload TEXT);
            CREATE TABLE b2_draft_batch_items(batch TEXT,task TEXT,outcome TEXT,PRIMARY KEY(batch,task));
        """)

    def _task(self, shop: str = "shop", **changes: object) -> str:
        """写入带敏感占位内容的合成反馈，按需替换运行或历史字段，返回服务端格式的任务号。"""
        task, visit = str(uuid4()), str(uuid4())
        data = {
            "id": task, "mode": "feedback", "shopId": shop, "revision": 6, "draftVersion": 2,
            "review": {"id": visit, "shopId": shop, "sourceKind": "internal_feedback", "text": "private-review"},
            "draft": "private-draft", "facts": {"verifiedFacts": "private-facts"},
            "messages": [{"content": "private-message"}], **changes,
        }
        self.db.execute("INSERT INTO b2_reply_tasks VALUES(?,?,?,?,?)",
                        (task, "private-owner", shop, "feedback:" + visit, json.dumps(data)))
        return task

    def _reject(self, source: Path | None = None, output: Path | None = None) -> None:
        """失败不得打印敏感内容、汇总成功数，或留下可以误当成完整备份的新目录。"""
        target = output or self.output
        existed = os.path.lexists(target)
        stdout = io.StringIO()
        with redirect_stdout(stdout), self.assertRaises(SystemExit) as error:
            main(["--source", str(source or self.source), "--output", str(target)])
        self.assertEqual(stdout.getvalue(), "")
        self.assertNotEqual(error.exception.code, 0)
        self.assertNotIn("private-", str(error.exception))
        self.assertNotIn(str(self.root), str(error.exception))
        self.assertEqual(os.path.lexists(target), existed)

    def test_wal_and_restore(self) -> None:
        """从命令行备份后恢复到另一目录，保留原始任务，核对清单白名单和来源完整性。"""
        self._enable()
        batch, run, request = (str(uuid4()) for _ in range(3))
        started = "2026-01-02T03:04:05.000Z"
        queued = self._task(automation={"batchId": batch, "attempts": 0, "nextAt": 120})
        self.db.execute("INSERT INTO b2_draft_batch_items VALUES(?,?,NULL)", (batch, queued))
        auto = self._task(automation={"attempts": 2, "nextAt": 230}, run={"id": run, "startedAt": started})
        manual = self._task(request={"id": request, "action": "revise"}, run={"id": str(uuid4()), "startedAt": started})
        failed = self._task(request={"id": str(uuid4()), "action": "draft"}, runError="private-error")
        self._task(mode="rehearsal", run={"id": "private-rehearsal"})
        self._task(runError="private-finished")
        self._task(decision={"kind": "skip"})
        self.db.execute("BEGIN IMMEDIATE")
        self._task(automation={"attempts": 0, "nextAt": 900})
        original = {p: p.read_bytes() for p in self.source.parent.iterdir()}
        self.assertTrue(original[self.source.with_name("shops.sqlite-wal")])
        result = subprocess.run([
            sys.executable, "-m", "scripts.deploy.b2_recovery", "--source", str(self.source), "--output", str(self.output),
        ], check=True, capture_output=True, text=True, timeout=15)
        self.assertEqual(json.loads(result.stdout), {"pending": 4})
        self.assertEqual(result.stderr, "")
        self.assertEqual({p: p.read_bytes() for p in self.source.parent.iterdir()}, original)

        backup = self.output / "shops.sqlite"
        manifest = self.output / "pending.jsonl"
        self.assertEqual(set(self.output.iterdir()), {backup, manifest})
        self.assertEqual(stat.S_IMODE(self.output.stat().st_mode), 0o700)
        for path in (backup, manifest):
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600)
        text = manifest.read_text(encoding="utf-8")
        self.assertNotIn("private-", text)
        rows = [json.loads(line) for line in text.splitlines()]
        self.assertEqual(len(rows), 4)
        records = {row["taskId"]: row for row in rows}
        self.assertEqual(records[queued], {
            "taskId": queued, "revision": 6, "draftVersion": 2, "batchId": batch, "requestId": None,
            "runId": None, "startedAt": None, "attempts": 0, "nextAt": 120,
        })
        for row in rows:
            self.assertEqual(row.keys(), records[queued].keys())
        self.assertEqual(records[auto], {
            **records[queued], "taskId": auto, "batchId": None, "runId": run, "startedAt": started,
            "attempts": 2, "nextAt": 230,
        })
        self.assertEqual(records[manual]["requestId"], request)
        self.assertIsNone(records[manual]["attempts"])
        self.assertIsNotNone(records[failed]["requestId"])
        self.assertIsNone(records[failed]["runId"])

        restored = self.root / "restored"
        with redirect_stdout(io.StringIO()):
            main(["--source", str(backup), "--output", str(restored)])
        self.assertEqual((restored / "pending.jsonl").read_bytes(), manifest.read_bytes())
        with closing(sqlite3.connect(restored / "shops.sqlite")) as db:
            self.assertEqual(db.execute("SELECT COUNT(*) FROM b2_reply_tasks").fetchone(), (7,))
            self.assertEqual(db.execute("SELECT owner FROM shops").fetchone(), ("private-owner",))
            self.assertEqual(db.execute("SELECT batch,task,outcome FROM b2_draft_batch_items").fetchone(),
                             (batch, queued, None))
        self._reject(output=restored)

    def test_before_first_use(self) -> None:
        """尚无 B2 表的门店库也可恢复，空清单不触发业务表初始化。"""
        stdout = io.StringIO()
        with redirect_stdout(stdout):
            main(["--source", str(self.source), "--output", str(self.output)])
        self.assertEqual(json.loads(stdout.getvalue()), {"pending": 0})
        self.assertEqual((self.output / "pending.jsonl").read_bytes(), b"")
        with closing(sqlite3.connect(self.output / "shops.sqlite")) as db:
            self.assertEqual(db.execute("SELECT name FROM sqlite_schema WHERE type='table'").fetchall(), [("shops",)])

    def test_legacy_run(self) -> None:
        """旧版详情执行没有批次表及逻辑请求，仍保留原始时间和运行编号，不补造重试信息。"""
        self._enable()
        self.db.execute("DROP TABLE b2_draft_batch_items")
        run, started = str(uuid4()), "2026-01-02T03:04:05Z"
        task = self._task(run={"id": run, "startedAt": started})
        with redirect_stdout(io.StringIO()):
            main(["--source", str(self.source), "--output", str(self.output)])
        self.assertEqual(json.loads((self.output / "pending.jsonl").read_bytes()), {
            "taskId": task, "revision": 6, "draftVersion": 2, "batchId": None, "requestId": None,
            "runId": run, "startedAt": started, "attempts": None, "nextAt": None,
        })

    def test_no_overwrite_or_links(self) -> None:
        """拒绝源目录内写入、已有空目标、路径链接与不安全的旁路日志。"""
        self._reject(output=self.source.parent / "new")
        self._reject(output=self.source)
        empty = self.root / "existing"
        empty.mkdir()
        self._reject(output=empty)
        link = self.root / "linked"
        link.symlink_to(empty, target_is_directory=True)
        self._reject(output=link)
        self._reject(output=link / "new")
        self.assertEqual(list(empty.iterdir()), [])
        alias = self.root / "alias"
        alias.symlink_to(self.source)
        self._reject(source=alias)
        alias.unlink()
        alias.hardlink_to(self.source)
        self._reject(source=alias)
        alias.unlink()
        journal = self.source.with_name("shops.sqlite-journal")
        journal.symlink_to(self.root / "missing")
        self._reject()
        journal.unlink()
        journal.write_bytes(b"private-hot-journal")
        self._reject()
        self.assertEqual(journal.read_bytes(), b"private-hot-journal")

    def test_unstable_source(self) -> None:
        """每轮主文件复制后实际提交新事务，拒绝将持续变化的 WAL 发布为稳定副本。"""
        copy = shutil.copyfile

        def write_during_copy(source: Path, target: Path) -> None:
            """仅在复制主文件时新增一条门店记录，保证 WAL 版本变化。"""
            copy(source, target)
            if source == self.source:
                self.db.execute("INSERT INTO shops VALUES(?,NULL,'{}')", (str(uuid4()),))

        with patch("scripts.deploy.migrate_from_systemd.shutil.copyfile", write_during_copy):
            self._reject()

    def test_bad_database_or_schema(self) -> None:
        """拒绝损坏、缺少门店表和不含门店配置的数据库，不能保留半份副本。"""
        other = self.source.with_name("bad.sqlite")
        other.write_bytes(b"private-corruption")
        self._reject(source=other)
        self.db.execute("DROP TABLE shops")
        self._reject()
        self.db.execute("CREATE TABLE shops(id, owner)")
        self._reject()

    def test_broken_batch(self) -> None:
        """双向核对任务和批次关系，不能遗漏孤立项或把不同门店拼为同一批次。"""
        self._enable()
        batch = str(uuid4())
        self.db.execute("INSERT INTO b2_draft_batch_items VALUES(?,?,NULL)", (batch, str(uuid4())))
        self._reject()
        self.db.execute("DELETE FROM b2_draft_batch_items")
        automation = {"batchId": batch, "attempts": 1, "nextAt": 250}
        first = self._task(automation=automation)
        self._reject()
        self.db.execute("INSERT INTO b2_draft_batch_items VALUES(?,?,NULL)", (str(uuid4()), first))
        self._reject()
        self.db.execute("UPDATE b2_draft_batch_items SET batch=?", (batch,))
        self.db.execute("INSERT INTO shops VALUES('other','private-owner','{}')")
        second = self._task(shop="other", automation=automation)
        self.db.execute("INSERT INTO b2_draft_batch_items VALUES(?,?,NULL)", (batch, second))
        self._reject()

    def test_invalid_pending_metadata(self) -> None:
        """只允许相符的门店和反馈标识，禁止任意明文通过编号、时间或调度字段流入清单。"""
        self._enable()
        for changes in (
            {"request": {"id": "private-secret"}}, {"request": {}}, {"shopId": "private-other"},
            {"run": {"id": str(uuid4()), "startedAt": "private-start"}},
            {"automation": {"attempts": True, "nextAt": 500}}, {"draftVersion": "private-body"},
        ):
            with self.subTest(fields=changes.keys()):
                self._task(**{"request": {"id": str(uuid4())}, **changes})
                self._reject()
                self.db.execute("DELETE FROM b2_reply_tasks")
