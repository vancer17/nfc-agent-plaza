"""米家所有者入口边界。只在临时目录及模拟 Unix 网关中运行，不向外发送登录或查询。"""

import json
import stat
import subprocess
import sys
import tempfile
import threading
import unittest
from base64 import b64encode
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from socketserver import UnixStreamServer
from urllib.parse import parse_qs, urlsplit

from camera_edge.config import read_private
from camera_edge.owner import _create, _load, _template
from camera_edge.sources import parse_source


class OwnerTests(unittest.TestCase):
    """用合成授权和真实文件权限验证授权重载与受限导入。"""

    def setUp(self) -> None:
        """准备独占测试目录和与上游追加格式一致的登录结果。"""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.owner = Path(temp.name)
        self.config = self.owner / "owner.yaml"
        self.password = "d" * 48
        _create(self.owner / "password", self.password + "\n")
        self.template = _template(self.password)
        self.login = 'xiaomi:\n  "123": V1:private\n'
        _create(self.config, self.template + self.login)

    def test_reload_only_original(self) -> None:
        """只允许原模板及其单一授权，拒绝增开端口、插值、多账号、链接和权限放宽。"""
        self.assertEqual(_load(self.owner), (self.password, "123", "V1:private"))
        self.config.write_text(self.template)
        self.assertEqual(_load(self.owner), (self.password, "", ""))
        for bad in (
            self.template.replace("127.0.0.1", "0.0.0.0"),
            self.template.replace("local_auth: true", "local_auth: false"),
            self.template + "rtsp: {}\n",
            self.template + self.login + '  "456": V1:extra\n',
            self.template + self.login.replace("private", "${OTHER}"),
        ):
            self.config.write_text(bad)
            with self.assertRaises(ValueError):
                _load(self.owner)
        self.config.write_text(self.template)
        self.config.chmod(0o640)
        with self.assertRaises(PermissionError):
            _load(self.owner)
        self.config.unlink()
        self.config.symlink_to(self.owner / "password")
        with self.assertRaises(OSError):
            _load(self.owner)

    def test_private_import(self) -> None:
        """用本机 Unix 套接字跑 CLI，确认不覆盖、不串设备、不回显凭据。"""
        calls: list[tuple[str, str | None]] = []
        base = "xiaomi://123:cn@192.168.0.8?model=example.camera.test&did="
        items = [{"name": "模拟入口", "url": base + "111"}, {"name": "其他机位", "url": base + "222"}]

        class OwnerAPI(BaseHTTPRequestHandler):
            """仅提供合成的授权清单。"""

            def do_GET(self) -> None:
                """返回 JSON 并记下本次授权请求。"""
                calls.append((self.path, self.headers.get("Authorization")))
                self.send_response(200)
                self.end_headers()
                self.wfile.write(json.dumps({"sources": items}).encode())

            def log_message(self, format: str, *args: object) -> None:
                """禁止请求记录进入测试输出。"""

        output = self.owner / "one.json"
        cmd = [
            sys.executable, "-m", "camera_edge.owner", "import", "--directory", str(self.owner),
            "--name", "模拟入口", "--region", "cn", "--owner-confirmed",
        ]
        with UnixStreamServer(str(self.owner / "api.sock"), OwnerAPI) as api:
            task = threading.Thread(target=api.serve_forever, args=(0.02,), daemon=True)
            task.start()
            try:
                first = subprocess.run(cmd + ["--output", str(output)], timeout=10, capture_output=True, check=False)
                self.assertEqual(first.returncode, 0, first.stderr)
                credentials = b64encode(f"owner:{self.password}".encode()).decode()
                self.assertEqual(calls, [("/api/xiaomi?id=123&region=cn", "Basic " + credentials)])
                self.assertEqual(stat.S_IMODE(output.stat().st_mode), 0o600)
                self.assertEqual(read_private(output)["token"], "V1:private")
                self.assertNotIn("222", output.read_text())
                # 默认请求高清，显式改用标清时仍应绑定同一镜头。
                hd = parse_source(read_private(output))
                self.assertEqual(parse_qs(urlsplit(hd.url).query)["subtype"], ["hd"])
                alternate = self.owner / "sd.json"
                subprocess.run(
                    cmd + ["--quality", "sd", "--previous", str(output), "--output", str(alternate)],
                    timeout=10, capture_output=True, check=True,
                )
                sd = parse_source(read_private(alternate))
                self.assertEqual(parse_qs(urlsplit(sd.url).query)["subtype"], ["sd"])
                self.assertEqual(sd.identity, hd.identity)
                items[0]["url"] = base + "333"
                for args in (
                    ["--output", str(output)],
                    ["--output", str(self.owner / "two.json"), "--previous", str(output)],
                ):
                    failed = subprocess.run(cmd + args, timeout=10, capture_output=True, check=False)
                    self.assertNotEqual(failed.returncode, 0)
                    for private in (b"V1:private", b"192.168.", self.password.encode()):
                        self.assertNotIn(private, first.stdout + first.stderr + failed.stdout + failed.stderr)
                self.assertFalse((self.owner / "two.json").exists())
                self.assertIn("did=111", output.read_text())
                # 与原登记仅有型号或所属账号不同，不能按同一台设备更新。
                items[0]["url"] = base + "111"
                for old, new in (("example.camera.test", "example.camera.other"), ("123:cn", "456:cn")):
                    previous = self.owner / "previous.json"
                    previous.write_text(output.read_text().replace(old, new))
                    previous.chmod(0o600)
                    failed = subprocess.run(
                        cmd + ["--output", str(self.owner / "two.json"), "--previous", str(previous)],
                        timeout=10, capture_output=True, check=False,
                    )
                    self.assertNotEqual(failed.returncode, 0)
                    self.assertFalse((self.owner / "two.json").exists())
            finally:
                api.shutdown()
                task.join(2)
