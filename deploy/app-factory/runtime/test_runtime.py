"""SQLPage 私有运行服务集成验收。使用真实二进制、隔离进程和临时库，不依赖广场凭据。"""

import os
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from urllib.parse import urlencode

from daemon import Runtime
from processes import JAIL
from project import Fault, manifest

INITIAL = "sqlpage/migrations/001_initial.sql"
UPGRADE = "sqlpage/migrations/002_cancel.sql"
BOOKING = {
    INITIAL: """CREATE TABLE book(id INTEGER PRIMARY KEY, room INTEGER, hour INTEGER, customer TEXT);
                CREATE UNIQUE INDEX slot ON book(room, hour);""",
    "index.sql": "SELECT 'table' AS component; SELECT * FROM book ORDER BY id;",
    "save.sql": """
        INSERT INTO book(room, hour, customer) VALUES(:room, :hour, :customer) ON CONFLICT DO NOTHING;
        SELECT 'status_code' AS component, CASE WHEN changes() = 1 THEN 201 ELSE 409 END AS status;
        SELECT 'text' AS component, '结果' AS contents;
    """,
}
CANCELLATION = {
    **BOOKING,
    UPGRADE: """ALTER TABLE book ADD COLUMN cancelled INTEGER NOT NULL DEFAULT 0;
                DROP INDEX slot;
                CREATE UNIQUE INDEX slot ON book(room, hour) WHERE cancelled = 0;""",
    "cancel.sql": """UPDATE book SET cancelled=1 WHERE id=:id;
                     SELECT 'redirect' AS component, '/' AS link;""",
    "index.sql": "SELECT 'table' AS component; SELECT * FROM book WHERE cancelled=0 ORDER BY id;",
}
BINARY = Path(os.environ.get("SQLPAGE_TEST_BINARY", "/opt/sqlpage")).resolve()


class ProjectTests(unittest.TestCase):
    """工程输入约束独立于模型指令和页面网关。"""

    def test_scope(self) -> None:
        """只允许平面页面和指定迁移，首页不可写，禁止切换数据库和动态运行代码。"""
        for name, content in [
            ("../test.sql", "SELECT 1"), ("sqlpage/sqlpage.json", "{}"),
            ("index.sql", "INSERT INTO foo VALUES(1)"),
            ("page.sql", "ATTACH DATABASE 'outside' AS other;"),
            ("page.sql", "PRAGMA query_only = 0;"),
            ("page.sql", "SELECT sqlpage.run_sql('sub.sql');"),
            ("page.sql", "SELECT sqlpage.exec('cmd');"),
            ("page.sql", "SELECT sqlpage.fetch('url');"),
            ("page.sql", "DROP TABLE book;"),
        ]:
            with self.subTest(name=name, content=content), self.assertRaises(Fault):
                manifest({**BOOKING, name: content}, False)
        project = manifest({**BOOKING, "report.sql": "SELECT 'delete', replace('AB','A','C');"}, False)
        self.assertEqual(project["writes"], ["save.sql"])


@unittest.skipUnless(BINARY.is_file(), "需指定 SQLPAGE_TEST_BINARY 或在运行镜像内执行")
class RuntimeTests(unittest.TestCase):
    """测试使用一次性数据卷，任何版本均不指向现有应用。"""

    def setUp(self) -> None:
        """为每个场景准备独占进程池与空目录。"""
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.runtime = Runtime(Path(directory.name), BINARY)
        self.addCleanup(self.runtime.pool.reap, True)

    def build(self, files: dict[str, str], **options) -> dict:
        """使用完整工程建立可试用版本。"""
        return self.runtime.dispatch("/build", {"files": files, **options})

    def publish(self, draft: dict, **options) -> str:
        """只传入待发布摘要和当前正式库引用。"""
        return self.runtime.dispatch("/publish", {
            "draft": draft["ref"], "digest": draft["digest"], **options,
        })["ref"]

    def request(self, ref: str, page: str = "/", **params) -> dict:
        """通过生产使用的 Unix 套接字执行真实表单和页面操作。"""
        return self.runtime.dispatch("/request", {
            "ref": ref, "path": page, "method": "POST" if params else "GET", "body": urlencode(params),
        })

    def book(self, ref: str, customer: str, room: int = 1, hour: int = 10) -> int:
        """登记一笔预约，以数据库反馈判断是否成功。"""
        return self.request(ref, "/save.sql", customer=customer, room=room, hour=hour)["status"]

    def test_publish_edit_restart(self) -> None:
        """验证正式与开发库分离、升级保留最新写入、重启后读回与取消重订。"""
        first = self.build(BOOKING, seed="INSERT INTO book VALUES(1,1,10,'试订');")
        self.assertIn("试订", self.request(first["ref"])["body"])
        live = self.publish(first)
        self.assertNotIn("试订", self.request(live)["body"])
        self.assertEqual(self.book(live, "甲"), 201)
        self.assertEqual(self.book(live, "重复"), 409)
        self.assertEqual(self.book(live, "乙", room=2), 201)
        draft = self.build(CANCELLATION, base=first["ref"])
        self.assertIn("试订", self.request(draft["ref"])["body"])
        self.assertEqual(self.book(live, "升级前新单", hour=11), 201)
        updated = self.publish(draft, base=live)
        self.runtime.pool.reap(True)
        page = self.request(updated)["body"]
        for name in ("甲", "乙", "升级前新单"):
            self.assertIn(name, page)
        self.assertNotIn("试订", page)
        self.assertEqual(self.request(updated, "/cancel.sql", id=1)["location"], "/")
        self.assertEqual(self.book(updated, "重新预订"), 201)
        self.assertNotIn("甲", self.request(updated)["body"])
        self.assertIn("甲", self.request(live)["body"])
        self.assertIn("重新预订", self.request(updated)["body"])

    def test_parallel(self) -> None:
        """两个客户端同时争抢同一时段，仅一条记录可以落库。"""
        ref = self.build(BOOKING)["ref"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            replies = [pool.submit(self.book, ref, name) for name in ("甲", "乙")]
        self.assertEqual(sorted(reply.result() for reply in replies), [201, 409])
        self.assertEqual(len(self.runtime.dispatch("/inspect", {"ref": ref, "table": "book"})), 1)

    def test_project_filesystem(self) -> None:
        """经真实启动器验证进程只能改自己的数据，不能读控制目录、其他项目和操作系统文件。"""
        current = self.runtime.root / self.build(BOOKING)["ref"]
        neighbor = self.build(BOOKING)["ref"]
        probe = """
            set -eu
            : < index.sql
            printf ok > ../data/probe
            if (: > index.sql) 2>/dev/null; then exit 11; fi
            if (: < ../manifest.json) 2>/dev/null; then exit 12; fi
            if (: < ../../NEIGHBOR/data/app.db) 2>/dev/null; then exit 13; fi
            if (: < /etc/passwd) 2>/dev/null; then exit 14; fi
            if (: < /proc/self/environ) 2>/dev/null; then exit 15; fi
        """.replace("NEIGHBOR", neighbor)
        subprocess.run([sys.executable, "-I", "-B", str(JAIL), str(Path("/bin/dash").resolve())],
                       cwd=current / "www", env={}, input=probe, text=True, check=True, timeout=10)
        self.assertEqual((current / "data/probe").read_text(), "ok")

    def test_boundaries(self) -> None:
        """正式库既不能用作试用基线，也不能通过模型工具读取。未授权路径和 GET 写入均失败。"""
        draft = self.build(BOOKING)
        live = self.publish(draft)
        for op in ("/read", "/inspect", "/drop"):
            with self.subTest(op=op), self.assertRaises(Fault):
                self.runtime.dispatch(op, {"ref": live})
        with self.assertRaises(Fault):
            self.build(BOOKING, base=live)
        self.assertEqual(self.request(live, "/save.sql")["status"], 405)
        for path in ("/../data/app.db", "//index.sql", "/sqlpage/sqlpage.json", "/%69ndex.sql"):
            self.assertEqual(self.request(live, path)["status"], 404)
        self.assertEqual(self.book(live, "独立单"), 201)
        second = self.publish(draft)
        self.assertNotIn("独立单", self.request(second)["body"])

    def test_failed_release(self) -> None:
        """迁移冲突、篡改或首页流式错误均不更改旧版本。"""
        first = self.build(BOOKING)
        live = self.publish(first)
        for room in (1, 2):
            self.assertEqual(self.book(live, f"门店记录{room}", room=room), 201)
        conflict = self.build({**BOOKING, UPGRADE: "CREATE UNIQUE INDEX one_room ON book(hour);"})
        broken = self.build({**BOOKING, "index.sql": "SELECT 'table' AS component; SELECT * FROM missing;"})
        for bad in (conflict, broken, {**first, "digest": "0" * 64}):
            with self.subTest(digest=bad["digest"]), self.assertRaises(Fault):
                self.publish(bad, base=live)
        with self.assertRaises(Fault):
            self.build({**BOOKING, INITIAL: "CREATE TABLE book(id INTEGER);"}, base=first["ref"])
        for ddl in ("DROP TABLE book;", "UPDATE book SET hour=3;", "ALTER TABLE book DROP COLUMN hour;"):
            with self.subTest(ddl=ddl), self.assertRaises(Fault):
                self.build({**BOOKING, UPGRADE: ddl})
        self.assertIn("门店记录2", self.request(live)["body"])

    def test_reap(self) -> None:
        """关闭闲置实例保留数据，只清理早期的无引用版本。"""
        keep = self.build(BOOKING)["ref"]
        stale = self.build(BOOKING)["ref"]
        recent = self.build(BOOKING)["ref"]
        self.assertEqual(self.book(keep, "保留"), 201)
        self.runtime.pool.active[self.runtime.root / keep].used -= 100
        self.runtime.pool.reap()
        self.assertFalse(self.runtime.pool.active)
        for ref in (stale, keep):
            os.utime(self.runtime.root / ref, (1, 1))
        self.assertEqual(self.runtime.dispatch("/prune", {"keep": [keep]}), 1)
        self.assertFalse((self.runtime.root / stale).exists())
        self.assertTrue((self.runtime.root / recent).exists())
        self.assertIn("保留", self.request(keep)["body"])


if __name__ == "__main__":
    unittest.main()
