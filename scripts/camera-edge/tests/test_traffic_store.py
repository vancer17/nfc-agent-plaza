"""客流集成回归。使用真实 SQLite、进程退出和回环 HTTP，覆盖原子修订、补传授权与缺测口径。"""

import csv
import io
import json
import sqlite3
import subprocess
import sys
import unittest
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from time import time

from traffic.delivery import receiver, send
from traffic.store import Store
from traffic.types import Event, rule_version

_TOKEN = "local-traffic-test-only-00000000"  # 仅用于本地临时测试接收端。
_KINDS = {"front": "door", "line": "zone", "view-a": "view"}  # 每秒共用同一供帧结果。


class TrafficStoreTest(unittest.TestCase):
    """本机单店仓储及设备凭据隔离。"""

    def setUp(self) -> None:
        """各场景使用独立的边缘和接收数据库。"""
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.local = Path(tmp.name) / "edge.db"
        self.remote = Path(tmp.name) / "received.db"
        self.store = self.enterContext(Store(self.local, "shop", "gateway"))

    def test_labels_version_and_scope(self) -> None:
        """通道名不随重排改变，新规则不接纳过时的进程或重叠的计划秒。"""
        self.assertEqual(self.store.label("a"), "区域 A")
        self.assertEqual(self.store.label("b"), "区域 B")
        version = rule_version(1, "a" * 64)
        self.store.bind("a", 1, "a" * 64, 10)
        self.store.write("a", version, 10, "seq1", _KINDS, valid=1)
        with Store(self.local, "shop", "gateway") as other:
            self.assertEqual(other.label("b"), "区域 B")
            self.assertEqual(other.label("a"), "区域 A")
            self.assertEqual(other.label("c"), "区域 C")
            other.bind("a", 1, "a" * 64, 0)
            with self.assertRaises(ValueError):
                other.bind("a", 1, "b" * 64, 11)
            with self.assertRaises(ValueError):
                other.bind("a", 2, "b" * 64, 10)
            other.bind("a", 2, "b" * 64, 11)
            with self.assertRaises(ValueError):
                self.store.write("a", version, 11, "seq2", _KINDS)
            with self.assertRaises(ValueError):
                self.store.bind("a", 1, "a" * 64, 11)
            other.write("a", rule_version(2, "b" * 64), 11, "seq3", _KINDS)
            self.assertEqual(self.store.pending(), 6)
        with self.assertRaises(ValueError):
            Store(self.local, "different", "gateway")

    def test_clock_cut_and_delay(self) -> None:
        """迟确认事件修订发生桶，人秒跨桶独立累计，缺测不填零。"""
        self.store.write("a", "v", 299, "first-private", _KINDS, valid=1, supplied=True,
                         peak={"line": 2}, person_seconds={"line": 2}, opened={"line": 1})
        outstanding = self.store.batch(3)
        self.store.write("a", "v", 300, "second-private", _KINDS, valid=0.5, supplied=True,
                         peak={"line": 2}, person_seconds={"line": 1},
                         events=[Event("front", "in", 299.8), Event("line", "enter", 299.3),
                                 Event("line", "dwell", 300.1, 0.8), Event("view-a", "visible", 300.2, 1.2)])
        self.assertEqual(self.store.acknowledge(outstanding), 1)
        self.assertFalse(self.store.write("a", "v", 300, "dup", _KINDS))
        self.assertEqual(self.store.resume("a"), (300, "second-private"))
        self.assertEqual(self.store.pending(), 5)
        earlier = {r["key"]: r for r in self.store.rows(0, 300)}
        later = {r["key"]: r for r in self.store.rows(300, 600)}
        self.assertEqual(earlier["front"]["in"], 1)
        self.assertIsNone(earlier["front"]["person_seconds"])
        self.assertEqual(earlier["line"]["enter"], 1)
        self.assertEqual(later["line"]["enter"], 0)
        self.assertEqual(later["line"]["average"], 2)
        self.assertEqual(later["line"]["dwell_count"], 1)
        self.assertEqual(later["line"]["dwell_seconds"], 0.8)
        self.assertEqual(later["view-a"]["visible_seconds"], 1.2)
        self.assertIsNone(later["view-a"]["dwell_seconds"])
        self.assertEqual(later["view-a"]["status"], "partial")
        self.assertEqual(later["front"]["in"], 0)
        csv_file = io.StringIO()
        self.store.export(0, 600, csv_file)
        self.assertNotIn("private", csv_file.getvalue())
        self.assertEqual(len(list(csv.DictReader(io.StringIO(csv_file.getvalue())))), 6)

    def test_gap_and_recovery(self) -> None:
        """30 秒有流，跨桶停机后补齐计划分母，重复执行不引入额外截断和人秒。"""
        kinds = {"line": "zone"}
        for second in range(30):
            count = 1 if second < 15 else 3
            self.store.write("a", "v", second, "cursor", kinds, valid=1, supplied=True,
                             person_seconds={"line": count}, peak={"line": count}, opened={"line": count})
        for _ in range(2):
            self.store.recover()
            self.store.gap("a", "v", 30, 700, "cursor", kinds)
        first, middle, last = self.store.rows(0, 700)
        self.assertEqual(first["valid_seconds"], 30)
        self.assertEqual(first["person_seconds"], 60)
        self.assertEqual(first["average"], 2)
        self.assertEqual(first["peak"], 3)
        self.assertEqual(first["right"], 3)
        self.assertEqual(first["coverage"], 0.1)
        self.assertEqual(middle["status"], "missing")
        self.assertIsNone(middle["average"])
        self.assertIsNone(middle["enter"])
        self.assertEqual(last["planned_seconds"], 100)
        self.assertEqual(last["quality"], {"unavailable": 100})
        self.assertEqual(self.store.resume("a"), (699, "cursor"))

    def test_histogram_and_protocol(self) -> None:
        """区分可合并直方图与溢出，拒绝质量字段注入。"""
        with self.assertRaises(ValueError):
            self.store.write("a", "v", 0, "", _KINDS, quality={"track_id": 1})
        self.store.write("a", "v", 0, "", {"line": "zone"}, valid=1,
                         events=[Event("line", "dwell", 0.1, 7)] * 9 + [Event("line", "dwell", 0.2, 5000)])
        row, = self.store.rows(0, 300)
        self.assertEqual(row["p90_upper"], 10)
        hist = row["histogram"]
        if not isinstance(hist, list):
            self.fail("直方图缺失")
        self.assertEqual(hist[-1], 1)

    def test_transaction_rollback_and_commit_survive_process_exit(self) -> None:
        """游标落盘前 SQL 失败整批撤销，进程未执行关闭时已提交结果仍可恢复。"""
        db = sqlite3.connect(self.local)
        self.addCleanup(db.close)
        db.execute("CREATE TRIGGER fail_progress BEFORE INSERT ON progress "
                   "BEGIN SELECT RAISE(ABORT,'fault'); END")
        with self.assertRaises(sqlite3.IntegrityError):
            self.store.write("a", "v", 0, "c", _KINDS, valid=1)
        self.assertEqual(self.store.pending(), 0)
        self.assertEqual(self.store.rows(0, 300), [])
        self.assertIsNone(self.store.resume("a"))
        db.execute("DROP TRIGGER fail_progress")
        subprocess.run([sys.executable, "-B", "-c", """
import os, sys
from pathlib import Path
from traffic.store import Store
s = Store(Path(sys.argv[1]), "shop", "gateway")
s.write("a", "v", 0, "c", {"line": "zone"}, valid=1, opened={"line": 1})
os._exit(0)
""", str(self.local)], cwd=Path(__file__).resolve().parents[1], check=True, timeout=5)
        self.store.recover()
        self.assertEqual(self.store.resume("a"), (0, "c"))
        self.assertEqual(self.store.rows(0, 300)[0]["right"], 1)
        self.assertEqual(self.store.pending(), 1)

    @contextmanager
    def server(self, start: int = 0, end: int | None = None, observed_end: int | None = None) -> Iterator[int]:
        """仅绑定临时回环端口，测试结束同步释放监听器。"""
        with receiver(self.remote, _TOKEN, "shop", "gateway", {"a"}, start,
                      end or int(time()) + 60, observed_end=observed_end) as server:
            thread = Thread(target=server.serve_forever, args=(0.02,))
            thread.start()
            try:
                yield server.server_port
            finally:
                server.shutdown()
                thread.join(timeout=3)

    def test_delivery_retry_and_conflict(self) -> None:
        """等价批次模拟确认丢失，旧修订不覆盖新修订，同修订不同内容拒绝。"""
        with self.server() as port:
            for name, count in (("original", 1), ("retry", 1), ("conflict", 2)):
                with Store(self.local.with_name(name), "shop", "gateway") as sender:
                    sender.write("a", "v", 0, "private_cursor", _KINDS, valid=1, peak={"line": count})
                    if name == "conflict":
                        with self.assertRaisesRegex(ValueError, "409"):
                            send(sender, port, _TOKEN)
                        self.assertEqual(sender.pending(), 3)
                    else:
                        self.assertEqual(send(sender, port, _TOKEN), 3)
                        self.assertEqual(sender.pending(), 0)
            self.store.write("a", "v", 0, "private_cursor", _KINDS, valid=1, peak={"line": 1})
            self.store.write("a", "v", 1, "private_cursor", _KINDS, valid=1, peak={"line": 4})
            self.assertEqual(send(self.store, port, _TOKEN), 3)
            with Store(self.local.with_name("stale"), "shop", "gateway") as stale:
                stale.write("a", "v", 0, "private_cursor", _KINDS, valid=1)
                self.assertEqual(send(stale, port, _TOKEN), 3)
        db = sqlite3.connect(self.remote)
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM received").fetchone(), (3,))
        revision, body = db.execute("SELECT revision,body FROM received WHERE key='line'").fetchone()
        self.assertEqual(revision, 2)
        self.assertEqual(json.loads(body)["peak"], 4)
        self.assertNotIn("private_cursor", body)
        self.assertNotIn(_TOKEN, body)

    def test_grace_period_does_not_extend_observation(self) -> None:
        """补传可在计划完成后进行，计划外一秒也不得写入或覆盖之前已确认的桶。"""
        with self.server(observed_end=11) as port:
            self.store.write("a", "v", 10, "cursor", _KINDS, valid=1)
            self.assertEqual(send(self.store, port, _TOKEN), 3)
            self.store.write("a", "v", 11, "next", _KINDS, valid=1)
            with self.assertRaisesRegex(ValueError, "403"):
                send(self.store, port, _TOKEN)
            self.assertEqual(self.store.pending(), 3)
        db = sqlite3.connect(self.remote)
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT MAX(revision) FROM received").fetchone(), (1,))

    def test_delivery_rejects_wrong_authority(self) -> None:
        """绑定密钥、授权门店、通道和时段，失联与拒绝均保留未确认批次。"""
        self.store.write("a", "v", 10, "", _KINDS)
        with self.server(start=11) as port, self.assertRaisesRegex(ValueError, "403"):
            send(self.store, port, _TOKEN)
        with self.server(end=20) as port, self.assertRaisesRegex(ValueError, "403"):
            send(self.store, port, _TOKEN)
        with self.server() as port:
            with self.assertRaisesRegex(ValueError, "403"):
                send(self.store, port, "x" * 32)
            with Store(self.local.with_name("other_shop"), "other", "gateway") as other:
                other.write("a", "v", 10, "", _KINDS)
                with self.assertRaisesRegex(ValueError, "403"):
                    send(other, port, _TOKEN)
            self.store.write("b", "v", 10, "", _KINDS)
            with self.assertRaisesRegex(ValueError, "403"):
                send(self.store, port, _TOKEN)
        with self.assertRaises(OSError):
            send(self.store, port, _TOKEN)
        self.assertEqual(self.store.pending(), 6)
        db = sqlite3.connect(self.remote)
        self.addCleanup(db.close)
        self.assertEqual(db.execute("SELECT COUNT(*) FROM received").fetchone(), (0,))
