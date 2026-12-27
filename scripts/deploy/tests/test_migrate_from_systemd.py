"""使用临时的旧版站点和真实 WAL 数据库验证部署迁移，不读取现场配置或调用 systemd。"""

from __future__ import annotations

import hmac
import io
import json
import os
import shutil
import sqlite3
import stat
import unittest
from contextlib import closing, redirect_stdout
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

import yaml

from scripts.deploy.migrate_from_systemd import MigrationError, main
from scripts.monitor.capture.service import Route
from scripts.monitor.live.deploy import provision
from scripts.monitor.site_config import render


class MigrationTests(unittest.TestCase):
    """覆盖单店监控私有身份、多店业务归属、跨店 B1 与 SQLite 实际读写。"""

    def setUp(self) -> None:
        """准备不含生产材料的旧站点，保留尚未检查点的在线写入。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        home = patch.dict(os.environ, {"HOME": str(self.root)})
        home.start()
        self.addCleanup(home.stop)
        self.legacy = self.root / "legacy"
        self.config = self.root / "config"
        self.state = self.root / "state"
        self.env = self.root / "web.env"
        self.db_root = self.legacy / "data"
        self.capture = self.legacy / "capture"
        self.capture.mkdir(mode=0o700, parents=True)
        route = Route(28554, "a" * 64, "02:00:00:00:00:01")
        provision(self.legacy, {"door": route}, "shop1", 20)
        routes = {"door": {"port": route.port, "path": route.path, "mac": route.mac}}
        source = {
            "kind": "xiaomi", "url": "xiaomi://123:cn@192.168.50.2?did=1234&model=chuangmi.camera.81ac1",
            "token": "V1:example", "owner_confirmed": True,
        }
        for name, data in (("routes.json", routes), ("door.source.json", source)):
            path = self.capture / name
            path.write_text(json.dumps(data))
            path.chmod(0o600)
        self.monitor = self.db_root / "monitor/config.json"
        self.private = json.loads(self.monitor.read_bytes())
        self.private["sources"][0]["cameraId"] = "historic"
        self.monitor.write_text(json.dumps(self.private))
        source_url = self.private["sources"][0]["main"]
        fingerprint = hmac.digest(self.private["accessKey"].encode(), source_url.encode(), "sha256").hex()
        camera = {"enabled": True, "quality": "main", "cameraId": "historic", "sourceId": "door", "revision": 9}
        db = self.connection(self.db_root / "shops.sqlite")
        db.executescript("""
            CREATE TABLE shops(id,owner);
            CREATE TABLE users(id,name);
            CREATE TABLE user_sessions(id,user);
            CREATE TABLE monitor_analytics(shop,owner,payload,bindings);
            INSERT INTO shops VALUES('shop1','owner'),('shop2','other');
            INSERT INTO users VALUES(7,'owner');
            INSERT INTO user_sessions VALUES('session',7);
        """)
        db.execute("INSERT INTO monitor_analytics VALUES('shop1','owner',?,?)", (
            json.dumps({"cameras": [camera]}), json.dumps({"historic": fingerprint}),
        ))
        db.commit()
        self.single = self.db_root / "b1/single.sqlite"
        self.group = self.db_root / "b1/groups/all.sqlite"
        self.traffic = self.db_root / "monitor/traffic.sqlite"
        self.a2 = self.root / "a2/projects.sqlite"
        for path in (self.single, self.group, self.traffic, self.a2):
            self.connection(path).executescript("CREATE TABLE samples(id); INSERT INTO samples VALUES(9001);")
        bindings = {"groups": {"owner-group": {
            "dataFile": str(self.group), "datasourceId": "grp", "socket": "/run/plaza-b1-group.sock",
        }}}
        self.env.write_text(
            "ALIBABA_API_KEY='fake+demo=1'\nDEMO_MERCHANT_OWNER=owner\nDEMO_CONTENT_OWNER=legacy\n"
            "A1_LLM_TIMEOUT_MS=6500\nMONITOR_GATEWAY_RTSP_PORT=21999\nB1_OSM_FALLBACK=0\n"
            f"B1_HOST_DATA_FILE={self.single}\nB1_HOST_SHOP_ID=shop1\nB1_HOST_DATASOURCE_ID=one\n"
            f"B1_HOST_BINDINGS='{json.dumps(bindings)}'\nB1_HOST_SNAPSHOT_SOCKET=/run/plaza-b1-upload.sock\n"
        )
        (self.a2.parent / "clip.mp4").write_bytes(b"test-media")
        extras = self.root / "extras"
        extras.mkdir()
        (extras / "model.bin").write_bytes(b"model")
        self.args = [
            "--dry-run", "--legacy", str(self.legacy), "--web-env", str(self.env),
            "--config-root", str(self.config), "--state-root", str(self.state),
            "--a2-data", str(self.a2.parent), "--a2-cutout", str(extras), "--models", str(extras),
            "--a2-occ", str(extras),
        ]

    def connection(self, path: Path) -> sqlite3.Connection:
        """持有真实 WAL 连接，使导出不能依赖 SQLite 最后连接关闭时的自动回写。"""
        path.parent.mkdir(parents=True, exist_ok=True)
        db = sqlite3.connect(path)
        self.addCleanup(db.close)
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA wal_autocheckpoint=0")
        return db

    def snapshot(self) -> dict[Path, tuple[bytes, int]]:
        """记录源文件内容、修改时间及伴随文件集合，检查预演绝不写回源目录。"""
        return {
            path: (path.read_bytes(), path.stat().st_mtime_ns)
            for folder in (self.legacy, self.a2.parent) for path in folder.rglob("*") if path.is_file()
        }

    def test_wal_and_identity_survive_runtime_rebuild(self) -> None:
        """验证未合并的 WAL、历史账号与绑定、每个分卷及彻底移除运行配置后的无损重建。"""
        before = self.snapshot()
        self.assertTrue(any(path.name.endswith("-wal") for path in before))
        log = io.StringIO()
        with redirect_stdout(log):
            main(self.args)
        self.assertEqual(before, self.snapshot())
        private = self.config / "secrets"
        site = self.config / "config/plaza.yaml"
        raw = site.read_text()
        for secret in ("fake+demo=1", self.private["accessKey"], "a" * 64, "V1:example"):
            self.assertNotIn(secret, raw + log.getvalue())
        self.assertEqual((private / "plaza.env").read_text(), "ALIBABA_API_KEY=fake+demo=1\n")
        for file in private.rglob("*"):
            self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o700 if file.is_dir() else 0o600)
        values = yaml.safe_load(raw)
        self.assertEqual(values["security"]["demoMerchantOwner"], "owner")
        self.assertEqual(values["ai"]["a1"]["timeoutMs"], 6500)
        self.assertIs(values["maps"]["osmFallback"], False)
        self.assertEqual(values["b1"]["hostDataFile"], "/var/lib/plaza/b1-data/single.sqlite")
        self.assertEqual(values["b1"]["hostBindings"]["groups"]["owner-group"], {
            "socket": "/run/plaza-b1/group.sock", "datasourceId": "grp",
            "dataFile": "/var/lib/plaza/b1-data/groups/all.sqlite",
        })
        self.assertFalse((self.state / "shop-data/b1").exists())
        self.assertFalse((self.state / "shop-data/monitor/config.json").exists())
        self.assertEqual((self.state / "a2-data/clip.mp4").read_bytes(), b"test-media")
        for path in ("shop-data/monitor/traffic.sqlite", "a2-data/projects.sqlite",
                     "b1-data/single.sqlite", "b1-data/groups/all.sqlite"):
            with closing(sqlite3.connect(self.state / path)) as db:
                self.assertEqual(db.execute("SELECT id FROM samples").fetchall(), [(9001,)])
        with closing(sqlite3.connect(self.state / "shop-data/shops.sqlite")) as db:
            self.assertEqual(db.execute("SELECT * FROM shops ORDER BY id").fetchall(), [("shop1", "owner"), ("shop2", "other")])
            self.assertEqual(db.execute("SELECT users.name FROM users JOIN user_sessions ON users.id=user").fetchall(), [("owner",)])
        runtime = self.state / "runtime"
        shutil.rmtree(runtime)
        render(None, runtime, runtime_config=site, source_dir=private / "monitor/capture", private_state=private / "monitor/state")
        actual = json.loads((runtime / "data/monitor/config.json").read_bytes())
        self.assertEqual(actual["accessKey"], self.private["accessKey"])
        for key, value in self.private["sources"][0].items():
            self.assertEqual(actual["sources"][0][key], value)
        self.assertEqual(json.loads((runtime / "vision.json").read_bytes())["rtspPort"], 21999)
        self.assertEqual(json.loads((runtime / "encoder.json").read_bytes()), json.loads((self.legacy / "encoder.json").read_bytes()))
        with self.assertRaisesRegex(MigrationError, "空目标"):
            main(self.args)

    def test_refuses_unsupported_scope_and_path(self) -> None:
        """阻止按裸机位编号覆盖第二家店，拒绝把外部路径默认为已复制的 B1 文件。"""
        self.private["sources"].append({**self.private["sources"][0], "shopId": "shop2"})
        self.monitor.write_text(json.dumps(self.private))
        with self.assertRaisesRegex(MigrationError, "一个门店"):
            main([*self.args, "--shop-id", "shop1"])
        self.private["sources"].pop()
        self.monitor.write_text(json.dumps(self.private))
        self.env.write_text(self.env.read_text().replace(str(self.group), "/tmp/unmapped.sqlite"))
        with self.assertRaisesRegex(MigrationError, "data/b1"):
            main(self.args)
        self.assertFalse((self.config / "secrets").exists())
        self.assertFalse((self.state / "runtime").exists())

    def test_reject_conflicts_and_private_service_reinitialization(self) -> None:
        """旧私密 env 之间有冲突或已存在连镜凭据时不进行隐式覆盖。"""
        other = self.root / "service.env"
        other.write_text("ALIBABA_API_KEY=conflict\n")
        with self.assertRaisesRegex(MigrationError, "来源冲突") as context:
            main([*self.args, "--service-env", str(other)])
        self.assertNotIn("conflict", str(context.exception))
        old = self.root / ".config/nfc-agent-plaza/lianjing.env"
        old.parent.mkdir(parents=True)
        old.touch()
        with self.assertRaisesRegex(MigrationError, "持久加密密钥"):
            main(self.args)
        self.assertFalse(self.config.exists())

    def test_invalid_binding_and_corrupt_database_are_not_published(self) -> None:
        """校验失败时只清理本次临时文件，不发布缺失统计的半成品。"""
        self.private["accessKey"] = "b" * 48
        self.monitor.write_text(json.dumps(self.private))
        with redirect_stdout(io.StringIO()), self.assertRaisesRegex(MigrationError, "标定"):
            main(self.args)
        self.assertEqual(list(self.state.iterdir()), [])
        self.assertEqual(list(self.config.iterdir()), [])
