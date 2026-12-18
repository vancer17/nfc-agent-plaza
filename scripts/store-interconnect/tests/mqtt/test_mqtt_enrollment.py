"""M1 离线发证行为验证。只使用本轮隔离目录与合成账户，不需要 Broker。"""

import io
import json
import secrets
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path

from plaza_mqtt import enroll


class EnrollmentTests(unittest.TestCase):
    """通过发证工具公开入口验证持久化、隔离和故障恢复。"""

    def setUp(self) -> None:
        """为每次验证创建一个发放端和三个独立的合成安装。"""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.pool = self.root / "issuer"
        self.pub = self.pool / "issuer.pub"
        self.csv = self.root / "accounts.csv"
        self.host = "mqtt.example.invalid"
        self.name = secrets.token_hex(12)
        self.password = secrets.token_hex(16)
        self._csv(self.name, self.password)
        self.logs = io.StringIO()
        self.enterContext(redirect_stdout(self.logs))
        self.enterContext(redirect_stderr(self.logs))
        self.a, self.b, self.c = (self.root / node for node in "abc")
        for node in (self.a, self.b, self.c):
            self.assertEqual(self._run("request", node, self.host), 0)

    def _run(self, *args: Path | str) -> int:
        """调用公开入口并保留脱敏的运行记录。

        :param args: 测试命令及路径。
        """
        return enroll([str(arg) for arg in args])

    def _csv(self, name: str, password: str) -> None:
        """创建用于初始化或轮换的临时受限文件。

        :param name: 合成用户名。
        :param password: 合成口令。
        """
        self.csv.write_text(f"username,password\n{name},{password}\n")
        self.csv.chmod(0o600)

    def _init(self) -> None:
        """初始化独立测试台账。"""
        self.assertEqual(self._run("init", self.pool, self.csv, self.host), 0)

    def _issue(self, node: Path) -> int:
        """为指定实例发放独立的激活文件。

        :param node: 设备端隔离目录。
        """
        return self._run("issue", self.pool, node / "request.json", node / "activation")

    def test_competing_nodes_and_retry(self) -> None:
        """三台机器抢占两个账户，重复请求不能多领或复用其他设备的身份。"""
        with self.csv.open("a") as batch:
            batch.write(f"{secrets.token_hex(12)},{secrets.token_hex(16)}\n")
        self._init()
        with ThreadPoolExecutor(max_workers=6) as workers:
            results = list(workers.map(self._issue, (self.a, self.b, self.c) * 2))
        self.assertEqual(results.count(0), 4)
        self.assertEqual(results[:3], results[3:])
        names = set()
        for node in (self.a, self.b, self.c):
            if (node / "activation").exists():
                self.assertEqual(
                    self._run("activate", node, self.pub, node / "activation"), 0
                )
                account = node / "account.json"
                self.assertEqual(account.stat().st_mode & 0o777, 0o600)
                names.add(json.loads(account.read_text())["username"])
                self.assertNotIn(
                    self.password.encode(), (node / "activation").read_bytes()
                )
                self.assertNotIn(self.password, (node / "identity.json").read_text())
        self.assertEqual(len(names), 2)
        self.assertNotIn(self.password, self.logs.getvalue())
        self.assertNotIn(self.name, self.logs.getvalue())
        self.assertIn("+08:00", self.logs.getvalue())
        self.assertNotIn(self.password.encode(), (self.pool / "pool.bin").read_bytes())

    def test_wrong_deployment_forgery_and_stolen_package(self) -> None:
        """拒绝跨部署、改公钥、错设备、替换签发根和篡改激活文件。"""
        self._init()
        other = self.root / "elsewhere"
        self.assertEqual(self._run("request", other, "other.example.invalid"), 0)
        self.assertEqual(self._issue(other), 1)
        request = self.c / "request.json"
        payload = json.loads(request.read_text())
        payload["box"] = secrets.token_hex(32)
        request.write_text(json.dumps(payload))
        self.assertEqual(self._issue(self.c), 1)
        self.assertEqual(self._issue(self.a), 0)
        grant = self.a / "activation"
        self.assertEqual(self._run("activate", self.b, self.pub, grant), 1)
        bad = self.root / "bad.pub"
        bad.write_bytes(secrets.token_bytes(32))
        self.assertEqual(self._run("activate", self.a, bad, grant), 1)
        grant.write_bytes(grant.read_bytes() + b"!")
        self.assertEqual(self._run("activate", self.a, self.pub, grant), 1)
        self.assertFalse((self.a / "account.json").exists())
        self.assertFalse((self.b / "account.json").exists())

    def test_lost_output_and_terminal_revocation(self) -> None:
        """提交后导出失败也保留原归属，重发仅给原设备，停用后永久隔离。"""
        self._init()
        request = self.a / "request.json"
        self.assertEqual(self._run("issue", self.pool, request, self.csv), 1)
        self.assertEqual(self._issue(self.b), 1)
        self.assertEqual(self._issue(self.a), 0)
        self.assertEqual(self._run("revoke", self.pool, request), 0)
        self.assertEqual(self._run("revoke", self.pool, request), 0)
        self.assertEqual(self._issue(self.a), 1)
        self.assertEqual(self._issue(self.b), 1)
        self.assertEqual(self._run("init", self.pool, self.csv, self.host), 1)

    def test_rotate_and_reject_downgrade(self) -> None:
        """外部完成口令更换后轮换激活文件，重试不变更版本并拒绝回退。"""
        self._init()
        self.assertEqual(self._issue(self.a), 0)
        original = self.a / "activation"
        self.assertEqual(self._run("activate", self.a, self.pub, original), 0)
        changed = self.root / "changed"
        args = ("rotate", self.pool, self.a / "request.json", self.csv, changed)
        password = secrets.token_hex(16)
        self._csv(secrets.token_hex(12), password)
        self.assertEqual(self._run(*args), 1)
        self._csv(self.name, password)
        self.assertEqual(self._run(*args), 0)
        self.assertEqual(self._run(*args), 0)
        self.assertEqual(self._run("activate", self.a, self.pub, changed), 0)
        self.assertEqual(self._run("activate", self.a, self.pub, original), 1)
        account = json.loads((self.a / "account.json").read_text())
        self.assertEqual(account, {"username": self.name, "password": password})
        self._csv(self.name, self.password)
        self.assertEqual(
            self._run("rotate", self.pool, self.a / "request.json", self.csv, original),
            1,
        )

    def test_separate_issuer_and_merchant(self) -> None:
        """拒绝运营方和设备共用密钥目录，防止随安装打包发放台账。"""
        self.assertEqual(self._run("init", self.a, self.csv, self.host), 1)
        self.assertFalse((self.a / "issuer.key").exists())
        self._init()
        self.assertEqual(self._run("request", self.pool, self.host), 1)
        self.assertFalse((self.pool / "device.key").exists())

    def test_refuse_public_files_and_corrupt_state(self) -> None:
        """拒绝过宽的权限、主题通配符和被破坏的账本。"""
        self.csv.chmod(0o644)
        self.assertEqual(self._run("init", self.pool, self.csv, self.host), 1)
        self._csv("+" + self.name, self.password)
        self.assertEqual(self._run("init", self.pool, self.csv, self.host), 1)
        self._csv(self.name, self.password)
        self._init()
        ledger = self.pool / "pool.bin"
        ledger.write_bytes(ledger.read_bytes()[:-1])
        self.assertEqual(self._issue(self.a), 1)
        self.assertFalse((self.a / "activation").exists())
