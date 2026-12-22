"""P2-R1 客流授权、结算和独立本机 IPC 回归。

真实 P1 写入、WAL 并发及 A2 绑定使用隔离临时库。测试不访问摄像头和外部网络。
"""

import json
import os
import socket
import sqlite3
import subprocess
import sys
import time
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from tests.sharing_fixture import seconds, seed
from traffic import (
    WINDOW,
    Event,
    SharingStore,
    SourceInvalid,
    Store,
    Summary,
    load_plan,
)

_OWNER = "demo-merchant"  # 与测试经营库相符的本机主体。
_ORIGIN = "https://a.test"  # 仅用于核验本机站点。
_END = 1_800_028_800  # 北京时间午夜。
_START = _END - WINDOW  # 前一自然日的最后一个完整窗口。


class SummaryTests(unittest.TestCase):
    """只通过完整、真实的授权链读取指定门线，不使用数据库或授权 Mock。"""

    def setUp(self) -> None:
        """准备独占目录，每例按实际需要生成限时或长期计划。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.store = SharingStore(self.root / "traffic.json", self.root / "traffic.sqlite",
                                  self.root / "monitor.sqlite", self.root / "shops.sqlite", _ORIGIN)

    def prepare(self, start: int = _START, end: int | None = None) -> None:
        """生成单机位，保存来源端首次授权时固定的摘要。

        :param start: 计划起点。
        :param end: 限时计划终点。
        """
        seed(self.root, start, end=end)
        sources = self.store.sources(_OWNER)
        self.assertEqual(len(sources), 1)
        self.source = sources[0]["id"]
        self.assertRegex(self.source, "^[a-f0-9]{64}$")
        self.assertEqual(sources[0], {"id": self.source, "label": "示例门店 · 正门", "shopId": "shop_a"})

    def read(self, now: int = _END * 1000, since: int = _START * 1000) -> Summary:
        """按来源时钟读取最新窗口。

        :param now: 本地 Unix 毫秒。
        :param since: 当前有效授权的起点。
        :returns: 本机最小摘要。
        """
        return self.store.summary(_OWNER, self.source, since, now)

    def test_zero_missing_and_fractional_seconds(self) -> None:
        """跨日零值、299.8 秒和全窗缺测保持不同含义，不外推缺测数据。"""
        self.prepare()
        seconds(self.root, _START, _END)
        self.assertEqual(self.read(), {"start": _START * 1000, "end": _END * 1000, "state": "complete",
                                       "revision": 300, "entries": 0, "validMs": 300_000,
                                       "plannedMs": 300_000, "asOf": _END * 1000})
        seconds(self.root, _END, _END + WINDOW - 1, entries=3)
        seconds(self.root, _END + WINDOW - 1, _END + WINDOW, valid=.8)
        row = self.read((_END + WINDOW) * 1000)
        self.assertEqual((row["state"], row["validMs"], row["entries"]), ("partial", 299_800, 3))
        channel = load_plan(self.store.config).channels["front"]
        with Store(self.store.traffic, "sample", "local") as db:
            db.gap("front", channel.version, _END + WINDOW, _END + WINDOW * 2, "lost", channel.kinds)
        row = self.read((_END + WINDOW * 2) * 1000)
        self.assertEqual((row["state"], row["validMs"], row["entries"]), ("missing", 0, None))

    def test_completed_short_schedule(self) -> None:
        """限时计划已结束，120/120 仍只覆盖整个窗口的 40%，下窗不复用旧值。"""
        self.prepare(_START, _START + 120)
        seconds(self.root, _START, _START + 120, entries=2)
        row = self.read()
        self.assertEqual((row["state"], row["validMs"], row["plannedMs"], row["entries"]),
                         ("partial", 120_000, 120_000, 2))
        self.assertEqual(self.read((_END + WINDOW) * 1000)["state"], "unplanned")
        waiting = self.read(since=_START * 1000 + 1)
        self.assertEqual((waiting["state"], waiting["entries"], waiting["revision"]), ("waiting", None, 0))

    def test_cursor_and_missing_row(self) -> None:
        """未落库、未到包含末秒的游标、已完成但缺行均不能用零值代替。"""
        self.prepare()
        self.assertEqual(self.read()["state"], "pending")
        seconds(self.root, _START, _END - 1)
        self.assertEqual(self.read()["state"], "pending")
        self.assertEqual(self.read(_END * 1000 + 15_000)["state"], "delayed")
        seconds(self.root, _END - 1, _END)
        self.assertEqual(self.read()["state"], "complete")
        with closing(sqlite3.connect(self.store.traffic)) as db, db:
            db.execute("DELETE FROM buckets WHERE key='main'")
        self.assertEqual(self.read()["state"], "missing")
        with closing(sqlite3.connect(self.store.traffic)) as db, db:
            db.execute("UPDATE progress SET version='old'")
        self.assertEqual(self.read()["state"], "unavailable")

    def test_first_complete_granted_window(self) -> None:
        """授权起点晚一毫秒就跳过整窗，下一窗按新修订返回，不回补之前的进店。"""
        self.prepare()
        seconds(self.root, _START, _END, entries=8)
        seconds(self.root, _END, _END + WINDOW, entries=2)
        since = _START * 1000 + 1
        first_end = (_END + WINDOW) * 1000
        waiting = self.read(first_end - 1, since)
        self.assertEqual((waiting["state"], waiting["entries"], waiting["validMs"]), ("waiting", None, 0))
        allowed = self.read(first_end, since)
        self.assertEqual((allowed["state"], allowed["entries"], allowed["start"]), ("complete", 2, _END * 1000))
        self.assertEqual(self.read(first_end, _END * 1000 + 1)["state"], "waiting")

    def test_wal_and_late_confirmation(self) -> None:
        """WAL 写事务未提交时维持旧快照，延迟确认则替换旧桶，读取不修改补传和 ACK。"""
        self.prepare()
        seconds(self.root, _START, _END, entries=3)
        channel = load_plan(self.store.config).channels["front"]
        with Store(self.store.traffic, "sample", "local") as writer:
            original = writer.batch(10)
            with closing(sqlite3.connect(self.store.traffic)) as concurrent:
                self.assertEqual(concurrent.execute("PRAGMA journal_mode").fetchone(), ("wal",))
                concurrent.execute("BEGIN IMMEDIATE")
                concurrent.execute("DELETE FROM buckets")
                first = self.read()
                self.assertEqual(first["entries"], 3)
                concurrent.rollback()
            self.assertEqual(writer.batch(10), original)
            writer.write("front", channel.version, _END, "next", channel.kinds, valid=1., supplied=True,
                         events=[Event("main", "in", _END - .2)])
            second = self.read(_END * 1000 + 1000)
            self.assertEqual(second["entries"], 4)
            self.assertEqual(second["revision"], first["revision"] + 1)
            writer.acknowledge(original)
            self.assertEqual(writer.pending(), 3)
            before = writer.batch(10)
            self.assertEqual(self.read()["entries"], 4)
            self.assertEqual(writer.batch(10), before)
            writer.acknowledge(before)
            self.assertEqual(self.read()["entries"], 4)
            self.assertEqual(writer.pending(), 0)

    def test_rebinding_or_owner_transfer(self) -> None:
        """监控重新绑定同一路也要更换摘要，门店转移、站点不符时不给出入口。"""
        self.prepare()
        self.assertEqual(self.store.sources("other"), [])
        with closing(sqlite3.connect(self.store.access)) as db, db:
            db.execute("UPDATE monitor_bindings SET id=lower(hex(randomblob(16)))")
        with self.assertRaises(SourceInvalid):
            self.read()
        self.assertNotEqual(self.store.sources(_OWNER)[0]["id"], self.source)
        with closing(sqlite3.connect(self.store.shops)) as db, db:
            db.execute("UPDATE shops SET owner='other'")
        self.assertEqual(self.store.sources(_OWNER), [])
        self.assertEqual(self.store.sources("other"), [])

    def test_same_name_shops_require_unique_channel_owner(self) -> None:
        """同名门店按经营库主键匹配，同一通道同时绑定两家时拒绝交付。"""
        self.prepare()
        with closing(sqlite3.connect(self.store.shops)) as shops, shops:
            shops.execute("INSERT INTO shops SELECT 'shop_b',owner,json_set(config,'$.merchant.id','shop_b') "
                          "FROM shops WHERE id='shop_a'")
        self.assertEqual([source["shopId"] for source in self.store.sources(_OWNER)], ["shop_a"])
        with closing(sqlite3.connect(self.store.access)) as access, access:
            access.execute("INSERT INTO monitor_bindings SELECT origin,'shop_b',lower(hex(randomblob(16))),"
                           "json_set(binding,'$.shop','shop_b') FROM monitor_bindings WHERE shop='shop_a'")
        with self.assertRaises(SourceInvalid):
            self.store.sources(_OWNER)
        with self.assertRaises(SourceInvalid):
            self.read()
        # 经营库已发生主体转移，监控安装配置中仍有两份冲突的绑定，不能靠过滤掉移交门店继续共享。
        with closing(sqlite3.connect(self.store.shops)) as shops, shops:
            shops.execute("UPDATE shops SET owner='other' WHERE id='shop_a'")
        with self.assertRaises(SourceInvalid):
            self.store.sources(_OWNER)
        with closing(sqlite3.connect(self.store.access)) as access, access:
            access.execute("DELETE FROM monitor_bindings WHERE shop='shop_a'")
        replacement, = self.store.sources(_OWNER)
        self.assertEqual((replacement["shopId"], replacement["label"]), ("shop_b", "示例门店 · 正门"))
        self.assertNotEqual(replacement["id"], self.source)
        with self.assertRaises(SourceInvalid):
            self.read()
        with closing(sqlite3.connect(self.store.shops)) as shops, shops:
            shops.execute("UPDATE shops SET config=json_set(config,'$.merchant.id','shop_a') WHERE id='shop_b'")
        self.assertEqual(self.store.sources(_OWNER), [])

    def test_uncalibrated_door_needs_no_database(self) -> None:
        """即便通道名叫 door，未标定时也只给空列表，并立即阻断旧摘要。"""
        self.prepare()
        plan = json.loads(self.store.config.read_text())
        del plan["channels"][0]["door"]
        plan["channels"][0]["id"] = "door"
        self.store.config.write_text(json.dumps(plan))
        for path in (self.store.shops, self.store.traffic, self.store.access, self.root / "edge.json"):
            path.unlink()
        self.assertEqual(self.store.sources(_OWNER), [])
        with self.assertRaises(SourceInvalid):
            self.read()

    def test_device_and_analysis(self) -> None:
        """独立分析暂停、关机、来源更换和移除均阻断原授权。"""
        self.prepare()
        path = self.root / "front.operation.json"
        path.touch(mode=0o600)
        for enabled, analyze in ((True, False), (False, True)):
            path.write_text(json.dumps({"enabled": enabled, "analyze": analyze, "restart": ""}))
            self.assertEqual(self.store.sources(_OWNER), [])
            with self.assertRaises(SourceInvalid):
                self.read()
        path.unlink()
        device = self.root / "front.source.json"
        device.write_text(json.dumps({"kind": "rtsp", "url": "rtsp://127.0.0.1:8554/different"}))
        with self.assertRaises(SourceInvalid):
            self.read()
        device.unlink()
        self.assertEqual(self.store.sources(_OWNER), [])

    def test_reused_endpoint_requires_new_authorization(self) -> None:
        """旧机位释放后，即便新设备使用相同 RTSP 地址，原授权也不能继续读取。"""
        self.prepare()
        device = self.root / "front.source.json"
        replacement = self.root / "new.source.json"
        replacement.touch(mode=0o600)
        replacement.write_bytes(device.read_bytes())
        replacement.replace(device)
        self.assertNotEqual(self.store.sources(_OWNER)[0]["id"], self.source)
        with self.assertRaises(SourceInvalid):
            self.read()

    def test_xiaomi_lease_change_and_account_transfer(self) -> None:
        """米家设备正常换址保留同一入口，移交到另一个米家账号则要求重新授权。"""
        self.prepare()
        device = self.root / "front.source.json"
        fixture = {"kind": "xiaomi", "owner_confirmed": True, "token": "V1:no-real-token",
                   "url": "xiaomi://12:cn@192.168.1.100?did=11&model=test.camera.cam"}
        device.write_text(json.dumps(fixture))
        source = self.store.sources(_OWNER)[0]["id"]
        fixture["url"] = "xiaomi://12:cn@192.168.1.101?did=11&model=test.camera.cam"
        device.write_text(json.dumps(fixture))
        self.assertEqual(self.store.sources(_OWNER)[0]["id"], source)
        fixture["url"] = "xiaomi://34:cn@192.168.1.101?did=11&model=test.camera.cam"
        device.write_text(json.dumps(fixture))
        with self.assertRaises(SourceInvalid):
            self.store.summary(_OWNER, source, _START * 1000, _END * 1000)

    def test_fingerprint_and_maintenance(self) -> None:
        """显示名不改变授权，完整指纹不同、待复核、同名未标定均拒绝。"""
        self.prepare()
        plan = json.loads(self.store.config.read_text())
        plan["channels"][0]["label"] = "南门"
        self.store.config.write_text(json.dumps(plan))
        self.assertEqual(self.store.sources(_OWNER),
                         [{"id": self.source, "label": "示例门店 · 南门", "shopId": "shop_a"}])
        mark = self.root / ".maintenance.sample.local.json"
        mark.touch(mode=0o600)
        mark.write_text('{"front":{"revision":1,"fingerprint":null}}')
        with self.assertRaises(PermissionError):
            self.read()
        mark.unlink()
        with closing(sqlite3.connect(self.store.traffic)) as db, db:
            db.execute("UPDATE bindings SET fingerprint=substr(fingerprint,1,16)||lower(hex(randomblob(24)))")
        self.assertEqual(self.store.sources(_OWNER), [])
        del plan["channels"][0]["door"]
        plan["channels"][0]["revision"] = 2
        self.store.config.write_text(json.dumps(plan))
        seconds(self.root, _START, _START)
        self.assertEqual(self.store.sources(_OWNER), [])

    def test_foreign_database_is_rejected(self) -> None:
        """即使保留了同名表，也拒绝其他统计生产者的仓储身份。"""
        self.prepare()
        seconds(self.root, _START, _END)
        self.assertEqual(self.read()["state"], "complete")
        with closing(sqlite3.connect(self.store.traffic)) as db, db:
            db.execute("PRAGMA application_id=12345")
        with self.assertRaises(SourceInvalid):
            self.store.sources(_OWNER)
        with self.assertRaises(SourceInvalid):
            self.read()

    def test_ambiguous_segments_and_body(self) -> None:
        """禁止拼接同版不连续片段，正文主键或统计修订与索引不符时同样拒绝。"""
        self.prepare()
        seconds(self.root, _START, _START + 10)
        seconds(self.root, _START + 20, _END)
        self.assertEqual(self.read()["state"], "unavailable")
        seconds(self.root, _END, _END + WINDOW)
        now = (_END + WINDOW) * 1000
        self.assertEqual(self.read(now)["state"], "complete")
        for update in ("revision=revision+1", "body=json_set(body,'$.kind','zone')",
                       "body=json_set(body,'$.key','other')", "body=json_set(body,'$.first',0)"):
            with closing(sqlite3.connect(self.store.traffic)) as db, db:
                db.execute("UPDATE buckets SET " + update + " WHERE key='main' AND start=?", (_END,))
                db.commit()
                self.assertEqual(self.read(now)["state"], "unavailable")
                # 恢复桶正文及索引，防止前一项损坏掩盖后续断言。
                db.execute("UPDATE buckets SET revision=300,body=json_set(body,'$.kind','door','$.key','main',"
                           "'$.first',?) WHERE key='main' AND start=?", (_END, _END))


class SocketTests(unittest.TestCase):
    """拉起真实 CLI 和本机套接字，核验双向数据边界与停机清理。"""

    def setUp(self) -> None:
        """建立私有测试目录，不占用生产套接字和任一端口。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.endpoint = self.root / "summary.sock"
        end = int(time.time()) // WINDOW * WINDOW
        seed(self.root, end - WINDOW)
        seconds(self.root, end - WINDOW, end + WINDOW, entries=3)

    def launch(self, uid: int, *, activated: bool = False) -> None:
        """以独立进程启动，要求获准调用账号与内核凭据相符。

        :param uid: 配置接收的本地节点账号。
        :param activated: 从父进程继承测试套接字，验证按需启动。
        """
        command = [sys.executable, "-B", "-m", "traffic.sharing", "--config", str(self.root / "traffic.json"),
                   "--db", str(self.root / "traffic.sqlite"), "--access-db", str(self.root / "monitor.sqlite"),
                   "--shops-db", str(self.root / "shops.sqlite"), "--socket", str(self.endpoint),
                   "--origin", _ORIGIN, "--client-uid", str(uid)]
        if activated:
            listener = self.enterContext(socket.socket(socket.AF_UNIX, socket.SOCK_STREAM))
            listener.bind(str(self.endpoint))
            listener.listen(4)
            script = (
                "import os,sys; os.dup2(int(sys.argv[1]),3); "
                "os.environ.update(LISTEN_PID=str(os.getpid()),LISTEN_FDS='1'); "
                "os.execv(sys.argv[2],sys.argv[2:])"
            )
            process = subprocess.Popen([sys.executable, "-B", "-c", script, str(listener.fileno()), *command],
                                       pass_fds=(listener.fileno(),), stderr=subprocess.DEVNULL)
        else:
            process = subprocess.Popen(command, stderr=subprocess.DEVNULL)
        self.addCleanup(self.shutdown, process, activated)
        deadline = time.monotonic() + 4
        while not self.endpoint.is_socket():
            if process.poll() is not None or time.monotonic() >= deadline:
                self.fail("未能启动独立客流服务")
            time.sleep(.01)

    def shutdown(self, process: subprocess.Popen[bytes], activated: bool) -> None:
        """停止本例拥有的独立进程，确认有序清理私有套接字。

        :param process: 由本测试启动的子进程。
        :param activated: 父进程拥有的套接字不能由子进程移除。
        """
        process.terminate()
        self.assertEqual(process.wait(3), 0)
        self.assertEqual(self.endpoint.exists(), activated)

    def rpc(self, packet: bytes) -> bytes:
        """只读取一次本机响应，确认服务端随后关闭连接。

        :param packet: 测试请求。
        :returns: 本连接唯一响应，未获准则为空。
        """
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(2)
            sock.connect(str(self.endpoint))
            try:
                sock.sendall(packet + b"\n")
                with sock.makefile("rb") as stream:
                    line = stream.readline()
                    self.assertEqual(stream.read(), b"")
                    return line
            except (BrokenPipeError, ConnectionResetError):
                return b""

    @unittest.skipIf(os.getuid() == 0, "生产入口拒绝特权调用账号")
    def test_socket_activation(self) -> None:
        """模拟用户服务管理器传入 FD 3，无需实际注册或启动系统服务。"""
        self.launch(os.getuid(), activated=True)
        result = json.loads(self.rpc(b'{"op":"sources","owner":"demo-merchant"}'))
        self.assertEqual(result["sources"][0]["label"], "示例门店 · 正门")

    def test_uid(self) -> None:
        """同组目录下即便能连到端点，调用方 UID 不符仍不能读取。"""
        shared = self.root / "shared"
        shared.mkdir()
        shared.chmod(0o710)
        self.endpoint = shared / self.endpoint.name
        self.launch(os.getuid() + 1)
        self.assertEqual(self.rpc(b'{"op":"sources","owner":"demo-merchant"}'), b"")

    @unittest.skipIf(os.getuid() == 0, "生产入口拒绝特权调用账号")
    def test_protocol(self) -> None:
        """完整本机查询、投影白名单、输入拒绝、数据库占用及路径失效。"""
        self.launch(os.getuid())
        request = b'{"op":"sources","owner":"demo-merchant"}'
        listing = json.loads(self.rpc(request))
        source = listing["sources"][0]
        self.assertEqual(source.keys(), {"id", "label", "shopId"})
        self.assertEqual(source["shopId"], "shop_a")
        op = json.dumps({"op": "summary", "owner": _OWNER, "source": source["id"], "since": 0}).encode()
        response = json.loads(self.rpc(op))
        self.assertEqual(response.keys(), {"summary"})
        self.assertEqual(response["summary"].keys(), {
            "state", "start", "end", "asOf", "revision", "plannedMs", "validMs", "entries"})
        self.assertEqual(response["summary"]["entries"], 3)
        for packet in (op[:-1] + b',"start": 0}', op[:-1] + b',"shopId":"shop_a"}',
                       request[:-1] + b',"shopId":"shop_a"}', op.replace(b'"since": 0', b'"since": true'),
                       request[:-1] + b',"op":"export"}', b'{"op":"sql"}'):
            self.assertEqual(json.loads(self.rpc(packet)).keys(), {"error"})
        self.assertEqual(self.rpc(request + b"\n" + request), b"")
        with closing(sqlite3.connect(self.root / "monitor.sqlite")) as db:
            db.execute("BEGIN EXCLUSIVE")
            self.assertEqual(json.loads(self.rpc(op)), {"error": "unavailable"})
        with closing(sqlite3.connect(self.root / "monitor.sqlite")) as db, db:
            db.execute("DELETE FROM monitor_bindings")
        self.assertEqual(json.loads(self.rpc(op)), {"error": "source_invalid"})
        traffic = self.root / "traffic.sqlite"
        traffic.unlink()
        self.assertEqual(json.loads(self.rpc(request)), {"error": "unavailable"})
        self.assertFalse(traffic.exists())
