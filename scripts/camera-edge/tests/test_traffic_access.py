"""监控流授权回归。使用临时门店计划和两个真实 SQLite 连接，单独控制授权时钟。"""

import json
import sqlite3
import unittest
from contextlib import closing
from hashlib import sha256
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("监控授权测试使用客流 CPU 运行时")

from monitor.access import Access, Grant
from monitor.bridge import Bridge
from tests.test_traffic_monitor import _setup

_ORIGIN = "https://monitor.example:8443"  # 可信站点，测试期间不请求网络。
_SHOP = "merchant-one"  # 工作台门店编号，与边缘端门店别名独立核验。
_TOKEN = "a" * 43  # 固定长度的合成浏览器凭据，数据库只存摘要。
_PROOF = sha256(_TOKEN.encode()).hexdigest()
_WALL = 1_800_000_000  # 配对记录用 UTC 毫秒，票据及短租约另用单调秒。


def account_scope(db: sqlite3.Connection, proof: str, origin: str, socket: str, now: int,
                  shop: str = "store", actions: tuple[str, ...] = ()) -> None:
    """模拟同库工作台的授权投影。一份登录可同时对应多个门店，仅允许机位 a。"""
    db.executescript("""
        CREATE TABLE IF NOT EXISTS account_sessions(id TEXT PRIMARY KEY, token TEXT, expires INTEGER, absolute INTEGER);
        CREATE TABLE IF NOT EXISTS monitor_bindings(origin TEXT, shop TEXT, id TEXT);
        CREATE TABLE IF NOT EXISTS monitor_previews(session_id TEXT, origin TEXT, shop TEXT, binding_id TEXT, binding TEXT);
    """)
    scope = {"shop": shop, "edgeShop": "sample", "gateway": "local", "socket": socket,
             "channels": ["a"], "heat": False, "manage": False, "operate": bool(actions), "actions": actions}
    with db:
        db.execute("INSERT OR IGNORE INTO account_sessions VALUES(?,?,?,?)",
                   ("session", proof, (now + 60) * 1000, (now + 600) * 1000))
        db.execute("INSERT INTO monitor_bindings VALUES(?,?,?)", (origin, shop, shop + "-version"))
        db.execute("INSERT INTO monitor_previews VALUES(?,?,?,?,?)",
                   ("session", origin, shop, shop + "-version", json.dumps(scope)))


class AccessTests(unittest.TestCase):
    """验证工作台配对、一次性票据、媒体短租约和本机撤权的职责边界。"""

    def setUp(self) -> None:
        """监控桥只批准第一路。独立写连接模拟工作台与管理员提交的授权变更。"""
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = _setup(self.root)
        self.socket = self.root / "monitor.sock"
        self.bridge = Bridge(self.config, self.root, self.root / "traffic.sqlite", ["a"])
        self.access = Access(self.bridge, self.socket, self.root, _ORIGIN)
        self.addCleanup(self.access.close)
        self.clock = self.enterContext(patch("monitor.access.time"))
        self.clock.monotonic.return_value = 0.
        self.clock.time.return_value = _WALL
        self.database = self.root / "monitor.sqlite"
        self.writer = self.enterContext(closing(sqlite3.connect(self.database)))
        self.database.chmod(0o600)
        self.writer.execute("CREATE TABLE grants(token TEXT UNIQUE, shop TEXT, origin TEXT, "
                            "binding TEXT, expires INTEGER)")
        self.pair()

    def pair(self, proof: str = _PROOF, *, origin: str = _ORIGIN, seconds: int = 600,
             **overrides: object) -> None:
        """写入一份合成配对。可独立替换绑定字段以验证网关的二次核验。"""
        scope = {"shop": _SHOP, "edgeShop": "sample", "gateway": "local", "socket": str(self.socket),
                     "channels": ["a", "b"], "heat": True, "manage": False, "install": False}
        scope.update(overrides)
        with self.writer:
            self.writer.execute("INSERT OR REPLACE INTO grants VALUES(?,?,?,?,?)",
                                (proof, _SHOP, origin, json.dumps(scope), (_WALL + seconds) * 1000))

    def ticket(self, proof: str = _PROOF, shop: str = _SHOP) -> str:
        """走本机控制消息签发临时票据，返回内容不能夹带配对信息。"""
        doc = {"op": "ticket", "shop": "sample", "gateway": "local", "proof": proof, "store": shop}
        _, reply = self.access.local(json.dumps(doc).encode())
        if reply is None or not reply.meta.get("ok"):
            self.fail("合成授权未能签发票据")
        self.assertEqual(set(reply.meta), {"ok", "ticket"})
        ticket = reply.meta["ticket"]
        if not isinstance(ticket, str):
            self.fail("票据格式错误")
        self.assertRegex(ticket, r"^[A-Za-z0-9_-]{43}$")
        return ticket

    def renew(self, grant: Grant) -> None:
        """模拟经过门店校验的目录刷新，凭据不得转发到普通目录处理器。"""
        row = {"op": "list", "shop": "sample", "gateway": "local"}
        line, reply = self.access.local(json.dumps(dict(row, proof=grant.proof)).encode())
        self.assertIsNone(reply)
        self.assertEqual(json.loads(line), row)

    def test_cookie_origin_and_install_separation(self) -> None:
        """站点专属凭据只能出现一次，安装取景和普通预览不可互换。"""
        cookie = "__Host-plazaMonitor=" + _TOKEN
        self.assertEqual(self.access.proof(["misc=value; " + cookie]), _PROOF)
        for cookies in ([], [cookie, cookie], [cookie + "; " + cookie], [cookie[:-1]],
                        ["__Host-plazaInstaller=" + _TOKEN], ["plazaMonitorLocal=" + _TOKEN]):
            with self.assertRaises(PermissionError):
                self.access.proof(cookies)
        local = Access(self.bridge, self.socket, self.root, "http://127.0.0.1:3000")
        self.addCleanup(local.close)
        self.assertEqual(local.proof(["plazaMonitorLocal=" + _TOKEN]), _PROOF)
        for origin in ("http://monitor.example", _ORIGIN + "/path", "https://user@monitor.example"):
            with self.assertRaises(PermissionError):
                Access(self.bridge, self.socket, self.root, origin)
        installer = Bridge(self.config, self.root, self.root / "traffic.sqlite", ["a"], install=True)
        with self.assertRaises(PermissionError):
            Access(installer, self.socket, self.root, _ORIGIN)

    def test_login_scope_and_binding(self) -> None:
        """旧配对即使仍在表内也不生效。绑定更新和终端删除分别使活动租约和在途票据失效。"""
        stale = self.access.redeem(_PROOF, self.ticket())
        account_scope(self.writer, _PROOF, _ORIGIN, str(self.socket), _WALL, _SHOP)
        self.assertEqual(self.access.revoked({stale}), {stale})
        self.assertEqual(self.access.proof(["__Host-plazaAccount=" + _TOKEN]), _PROOF)
        with self.assertRaises(PermissionError):
            self.access.proof(["__Host-plazaMonitor=" + _TOKEN])
        grant = self.access.redeem(_PROOF, self.ticket())
        self.assertFalse(grant.heat)
        with self.writer:
            self.writer.execute("UPDATE monitor_bindings SET id='other'")
        self.assertEqual(self.access.revoked({grant}), {grant})
        with self.assertRaises(PermissionError):
            self.access.redeem(_PROOF, self.ticket())
        with self.writer:
            self.writer.execute("DELETE FROM account_sessions")
            self.writer.execute("UPDATE monitor_bindings SET id=shop || '-version'")
        with self.assertRaises(PermissionError):
            self.access.redeem(_PROOF, self.ticket())

    def test_login_renewal_and_multistore(self) -> None:
        """滚动续期不替换控制授权。只有当前店的目录轮询可延长自己的媒体租约。"""
        for shop in (_SHOP, "second"):
            account_scope(self.writer, _PROOF, _ORIGIN, str(self.socket), _WALL, shop)
        first = self.access.redeem(_PROOF, self.ticket())
        second = self.access.redeem(_PROOF, self.ticket(shop="second"))
        self.assertFalse(self.access.revoked({first, second}))
        with self.writer:
            self.writer.execute("UPDATE account_sessions SET expires=expires+60000")
        self.assertFalse(self.access.revoked({first, second}))
        self.clock.monotonic.return_value = 23.
        command = {"op": "list", "shop": "sample", "gateway": "local", "proof": _PROOF, "store": _SHOP}
        line, reply = self.access.local(json.dumps(command).encode())
        self.assertIsNone(reply)
        self.assertNotIn("proof", json.loads(line))
        self.assertNotIn("store", json.loads(line))
        self.clock.monotonic.return_value = 25.
        self.clock.time.return_value = _WALL + 61
        self.assertEqual(self.access.revoked({first, second}), {second})
        self.clock.time.return_value = _WALL + 120
        self.assertFalse(self.access.valid(first))
        with self.assertRaises(PermissionError):
            self.access.redeem(_PROOF, self.ticket())

    def test_one_time_ticket_and_expiration(self) -> None:
        """票据绑定浏览器，误用、成功兑换和超过有效期都不能再兑换。"""
        wrong = self.ticket()
        with self.assertRaises(PermissionError):
            self.access.redeem("f" * 64, wrong)
        with self.assertRaises(PermissionError):
            self.access.redeem(_PROOF, wrong)
        ticket = self.ticket()
        grant = self.access.redeem(_PROOF, ticket)
        self.assertEqual((grant.channels, grant.shop, grant.heat), (frozenset({"a"}), _SHOP, True))
        with self.assertRaises(PermissionError):
            self.access.redeem(_PROOF, ticket)
        late = self.ticket()
        self.clock.monotonic.return_value = 15.
        with self.assertRaises(PermissionError):
            self.access.redeem(_PROOF, late)

    def test_issuance_scope_and_plan_replacement(self) -> None:
        """多余指令、错店、错网关和失效的边缘计划不能签发实时票据。"""
        doc = {"op": "ticket", "shop": "sample", "gateway": "local", "proof": _PROOF, "store": _SHOP}
        for changed in ({"shop": "other"}, {"gateway": "other"}, {"proof": "bad"},
                        {"store": ""}, {"channels": ["a"]}):
            _, reply = self.access.local(json.dumps({**doc, **changed}).encode())
            self.assertEqual(reply and reply.meta, {"ok": False, "reason": "denied"})
        self.config.unlink()
        _, reply = self.access.local(json.dumps(doc).encode())
        self.assertEqual(reply and reply.meta, {"ok": False, "reason": "denied"})

    def test_recheck_binding_on_redemption(self) -> None:
        """签发后修改配对也须在兑换时拦下，不能仅信任票据中的门店编号。"""
        with self.assertRaises(PermissionError):
            self.access.redeem(_PROOF, self.ticket(shop="merchant-two"))
        for changed in ({"origin": "https://other.example"}, {"edgeShop": "other"}, {"gateway": "other"},
                        {"shop": "merchant-two"}, {"socket": "/different"}, {"install": True},
                        {"channels": ["a", 1]}, {"seconds": 0}):
            with self.subTest(fields=changed):
                self.pair()
                ticket = self.ticket()
                self.pair(**changed)
                with self.assertRaises(PermissionError):
                    self.access.redeem(_PROOF, ticket)

    def test_directory_renewal_cannot_revive_expired_lease(self) -> None:
        """在下一轮撤权扫描之前发送过期续约，验证租约不能被延迟的目录请求复活。"""
        second = "b" * 64
        self.pair(second)
        first = self.access.redeem(_PROOF, self.ticket())
        other = self.access.redeem(second, self.ticket(second))
        self.clock.monotonic.return_value = 24.
        self.renew(first)
        self.clock.monotonic.return_value = 25.
        self.assertFalse(self.access.valid(other))
        self.renew(other)
        self.assertFalse(self.access.valid(other))
        self.assertTrue(self.access.valid(first))
        self.assertEqual(self.access.revoked({first, other}), {other})
        self.clock.monotonic.return_value = 49.
        self.assertFalse(self.access.valid(first))

    def test_absolute_expiration(self) -> None:
        """续租不能突破配对的绝对截止时间，墙钟到期不依赖数据库更新。"""
        self.pair(seconds=30)
        grant = self.access.redeem(_PROOF, self.ticket())
        self.assertFalse(self.access.revoked({grant}))
        self.clock.monotonic.return_value = 20.
        self.renew(grant)
        self.clock.time.return_value = _WALL + 30
        self.assertFalse(self.access.valid(grant))
        self.assertEqual(self.access.revoked({grant}), {grant})

    def test_version_poll_and_external_revocation(self) -> None:
        """用真实 SQL 追踪证明帧级校验零查询，只有外部事务提交后才重读活跃配对。"""
        second = "b" * 64
        self.pair(second)
        first = self.access.redeem(_PROOF, self.ticket())
        other = self.access.redeem(second, self.ticket(second))
        active = {first, other}
        self.assertFalse(self.access.revoked(active))
        db = self.access.db
        if db is None:
            self.fail("缺少可追踪的授权连接")
        queries: list[str] = []
        db.set_trace_callback(queries.append)
        for grant in active:
            for _ in range(20):
                self.assertTrue(self.access.valid(grant))
        self.assertFalse(queries)
        self.writer.execute("DELETE FROM grants WHERE token=?", (_PROOF,))
        self.assertFalse(self.access.revoked(active))
        self.assertEqual([q.lower() for q in queries], ["pragma data_version"])
        self.writer.commit()
        queries.clear()
        self.assertEqual(self.access.revoked(active), {first})
        self.assertEqual(sum("from grants" in q.lower() for q in queries), 2)
        self.assertIs(self.access.db, db)
        queries.clear()
        self.assertFalse(self.access.revoked({other}))
        self.assertEqual([q.lower() for q in queries], ["pragma data_version"])
        self.pair(second, heat=False)
        self.assertEqual(self.access.revoked({other}), {other})

    def test_database_replacement_invalidates_everything(self) -> None:
        """即使新文件内容相同，替换权限库后旧会话与在途票据也必须一起失效。"""
        grant = self.access.redeem(_PROOF, self.ticket())
        pending = self.ticket()
        replacement = self.root / "replacement.sqlite"
        with closing(sqlite3.connect(replacement)) as backup:
            self.writer.backup(backup)
        replacement.chmod(0o600)
        replacement.replace(self.database)
        self.assertEqual(self.access.revoked({grant}), {grant})
        self.assertFalse(self.access.valid(grant))
        with self.assertRaises(PermissionError):
            self.access.redeem(_PROOF, pending)
