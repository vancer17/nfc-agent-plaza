"""部署验收测试。用真实回环端口与合成的 SQLite 规则核验快照，不依赖 Docker 或现场监控。"""

import hmac
import io
import json
import sqlite3
import threading
import time
import unittest
from contextlib import closing, redirect_stdout
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

from scripts.deploy import verify


class VerifyTests(unittest.TestCase):
    """检查 Compose JSON 解析、健康状态及本机视觉服务的授权与连续性。"""

    def test_rejects_missing_starting_and_duplicate_services(self) -> None:
        """声明过健康检查的服务只接受 healthy，单例容器和退出状态均需精确匹配。"""
        services = {"web": {"healthcheck": {"test": ["CMD", "ready"]}}, "lianjing-init": {"restart": "no"}}
        row = {"Service": "web", "State": "running", "Health": "healthy"}
        init = {"Service": "lianjing-init", "State": "exited", "ExitCode": 0}
        rows = verify._states(json.dumps(row) + "\n" + json.dumps(init))
        self.assertEqual(verify._failures(set(services), services, rows), [])
        for payload in (
            [row], [row, row, init], [row, {**init, "ExitCode": 1}], [row, {**init, "State": "running"}],
            [{**row, "State": "restarting"}, init],
            *[[{**row, "Health": health}, init] for health in ("starting", "unhealthy", "")],
        ):
            with self.subTest(payload=payload):
                self.assertTrue(verify._failures(set(services), services, verify._states(json.dumps(payload))))

    def test_explicit_service_ignores_unselected_profiles(self) -> None:
        """局部发布不因其他 profile 缺失而失败，Compose 查询保留同一组 profile。"""
        services = {"web": {}, "b1-tunnel": {}}
        with patch.object(verify, "_compose", side_effect=[
            json.dumps({"services": services}), json.dumps({"Service": "web", "State": "running"}),
        ]) as command, redirect_stdout(io.StringIO()):
            verify.main(["--profile", "b1", "--profile", "lan", "web"])
        self.assertEqual(command.call_args.args[0][-4:], ["--profile", "b1", "--profile", "lan"])

    def test_authenticated_snapshot_and_stalled_sequence(self) -> None:
        """通过真实 HTTP 校验私有快照令牌、同一机位的帧龄和更新序号，拒绝静止画面。"""
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = Path(folder.name)
        runtime = root / "runtime"
        private = runtime / "data/monitor/config.json"
        private.parent.mkdir(parents=True)
        key = "7" * 48
        private.write_text(json.dumps({"accessKey": key, "sources": [{"shopId": "site", "id": "door"}]}))
        private.chmod(0o600)
        rule = {"cameraId": "camera", "sourceId": "door", "quality": "main", "revision": 7, "enabled": True}
        with closing(sqlite3.connect(root / "shops.sqlite")) as database:
            database.executescript("""
                CREATE TABLE shops(id, owner);
                INSERT INTO shops VALUES('site', 'owner');
                CREATE TABLE monitor_analytics(shop,owner,payload);
            """)
            database.execute("INSERT INTO monitor_analytics VALUES('site','owner',?)", (json.dumps({"cameras": [rule]}),))
            database.commit()
        (root / "monitor").mkdir()
        with closing(sqlite3.connect(root / "monitor/traffic.sqlite")) as db:
            db.executescript("PRAGMA journal_mode=WAL; CREATE TABLE traffic_buckets(camera);")
        expected = "Bearer " + hmac.digest(key.encode(), b"monitor/analytics/snapshot", "sha256").hex()
        counter = 0
        advancing = True

        class Snapshot(BaseHTTPRequestHandler):
            """提供只有合法请求才能读取的合成快照，模拟正常和停滞的视觉进程。"""

            def log_message(self, format: str, *args: object) -> None:
                """关闭含请求字段的访问日志。"""

            def do_GET(self) -> None:
                """校验命中的门店、机位和内部受信令牌后返回预期序号。"""
                nonlocal counter
                if self.headers.get("Authorization") != expected or self.path != "/snapshot?shopId=site&cameraIds=camera":
                    self.send_error(403)
                    return
                counter += int(advancing)
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"items": [{
                    **rule, "seq": counter, "ageMs": 50, "streamEpoch": "abc", "status": "ok",
                }]}).encode())

        service = {"volumes": [
            {"type": "bind", "source": str(root), "target": "/var/lib/plaza/shop-data"},
            {"type": "bind", "source": str(runtime / "data/monitor"), "target": "/var/lib/plaza/runtime/data/monitor"},
            {"type": "bind", "source": str(runtime / "vision.json"), "target": "/var/lib/plaza/runtime/vision.json"},
        ]}
        with ThreadingHTTPServer(("127.0.0.1", 0), Snapshot) as server:
            (runtime / "vision.json").write_text(json.dumps({"snapshotPort": server.server_port}))
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:
                self.assertIn("持续更新", verify._vision(service, time.monotonic() + 2))
                advancing = False
                with self.assertRaisesRegex(verify.VerificationError, "供帧未通过"):
                    verify._vision(service, time.monotonic() + 0.1)
            finally:
                server.shutdown()
                thread.join()
