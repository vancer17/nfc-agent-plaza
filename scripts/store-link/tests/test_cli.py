"""从正式命令入口启动隔离的本机管理接口，停用时无需存在任何信令或业务凭据。"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path
from uuid import uuid4

from store_link import notice


class StartupTests(unittest.TestCase):
    """覆盖首次安装、缺失配置、正常退出以及重复使用同一状态目录。"""

    @unittest.skipIf(os.getuid() == 0, "生产入口拒绝将 root 指定为工作台用户")
    def test_restart_disabled(self) -> None:
        """用同一份本机账本重启两次，检查套接字权限与无凭据拒绝路径。"""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            channel = root / "web.sock"
            args = [
                sys.executable,
                "-BP",
                "-m",
                "store_link",
                "--local",
                "--web-uid",
                str(os.getuid()),
                "--owner",
                "merchant",
                "--socket",
                str(channel),
            ]
            for name in ("root", "device", "status", "membership", "pin", "ca"):
                args.extend(["--" + name, str(root / name)])

            def call(op: str, **values: object) -> dict[str, object]:
                """向本机服务发一次管理请求。

                :param op: 操作名。
                :param values: 对应控制参数。
                """
                fields = dict(op=op, owner="merchant", actor="admin", **values)
                with socket.socket(socket.AF_UNIX) as sock:
                    sock.settimeout(3)
                    sock.connect(str(channel))
                    sock.sendall(json.dumps(fields).encode() + b"\n")
                    with sock.makefile("rb") as reader:
                        response = json.loads(reader.readline())
                assert isinstance(response, dict)
                return response

            for iteration in range(2):
                with subprocess.Popen(args, cwd=root) as process:
                    try:
                        for _ in range(200):
                            if channel.is_socket() or process.poll() is not None:
                                break
                            time.sleep(0.025)
                        self.assertTrue(channel.is_socket())
                        self.assertEqual(channel.stat().st_mode & 0o777, 0o600)
                        status = call("status")
                        self.assertEqual(status["revision"], iteration)
                        self.assertFalse(status["enabled"])
                        self.assertEqual(call("list"), {"error": "disabled"})
                        version, digest = notice()
                        self.assertEqual(
                            call(
                                "enable",
                                version=version,
                                digest=digest,
                                key=str(uuid4()),
                                revision=iteration,
                            ),
                            {"error": "unconfigured"},
                        )
                        self.assertFalse(call("disable", key=str(uuid4()))["enabled"])
                    finally:
                        process.terminate()
                        try:
                            process.wait(5)
                        except subprocess.TimeoutExpired:
                            process.kill()
                            raise
                    self.assertEqual(process.returncode, 0)
                self.assertFalse(channel.exists())
