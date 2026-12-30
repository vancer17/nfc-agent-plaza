"""隔离复测门店入口。先准备两份预构建镜像，再运行 python3 scripts/deploy/test_lan_gateway.py。

Caddy 容器只有回环接口。测试客户端和模拟 Web 共享该网络，不发布端口，不连接现役服务。
"""

from __future__ import annotations

import argparse
import http.client
import json
import os
import ssl
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

# 同网段的门店设备、顾客、管理设备，以及一个不在门店网段内的地址。
EDGE, GUEST, ADMIN, OTHER = "127.27.1.2", "127.27.1.8", "127.27.1.42", "127.27.2.8"
first_received = threading.Event()


class Web(BaseHTTPRequestHandler):
    """模拟 Web 只回显实际收到的路径、请求方法和请求头，方便核对代理行为。"""

    def log_message(self, format: str, *args: object) -> None:
        """只让测试失败输出具体上下文。"""

    def respond(self) -> None:
        """普通请求回传 JSON，流式请求在客户端确认前不发第二段。"""
        self.send_response(200)
        if self.path == "/api/a5/turn":
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            self.wfile.write(b"data: first\n\n")
            self.wfile.flush()
            self.wfile.write(b"data: done\n\n" if first_received.wait(3) else b"buffered")
            return
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        if self.command != "HEAD":
            headers = {key.lower(): value for key, value in self.headers.items()}
            self.wfile.write(json.dumps([self.command, self.path, headers]).encode())

    do_GET = do_HEAD = do_POST = do_PATCH = do_PUT = do_DELETE = respond


def verify() -> None:
    """在无外网的共享命名空间里，以临时签发的根证书验证真实 80、443 入口。"""
    trust = ssl.create_default_context(cadata=sys.stdin.read())
    cookies = "a2_device=abc; plaza_session=merchant; a3_member_demo=def; a5_call_demo=ghi"
    forged = {"Cookie": cookies, "Authorization": "Bearer test", "X-Forwarded-Host": "localhost",
              "X-Forwarded-Port": "9999", "X-Forwarded-For": ADMIN, "X-Real-IP": ADMIN, "X-Plaza-Local-Peer": "1",
              "Forwarded": "for=" + ADMIN, "X-Forwarded-Proto": "https", "X-Matched-Path": "/test",
              "X-Middleware-Test": "sample", "X-Nextjs-Test": "sample", "X-Invoke-Test": "sample"}

    def check(method: str, path: str, expected: int = 200, *, tls: bool = False,
              source: str = GUEST, host: str = EDGE, admin: bool = False) -> None:
        """检查实际代理请求。拒绝请求不得由默认返回 200 的模拟上游处理。"""
        if tls:
            conn = http.client.HTTPSConnection(host, timeout=6, source_address=(source, 0), context=trust)
        else:
            conn = http.client.HTTPConnection(host, timeout=6, source_address=(source, 0))
        try:
            conn.request(method, path, headers=forged)
            res = conn.getresponse()
            case = (method, host, path, source, tls)
            assert res.status == expected, (case, expected, res.status)
            if expected == 302:
                assert res.getheader("Location") == "/", case
            if expected != 200 or method == "HEAD":
                return
            if path == "/_gateway/ready":
                assert not res.read(), case
                return
            if path == "/api/a5/turn":
                assert res.readline() == b"data: first\n", case
                first_received.set()
                assert res.read() == b"\ndata: done\n\n", case
                return
            verb, upstream, headers = json.loads(res.read())
            target = path if admin or path.split("?")[0] != "/" else "/customer" + path[1:]
            assert (verb, upstream) == (method, target), (case, upstream)
            assert headers["host"] == headers["x-forwarded-host"] == host, case
            assert headers["x-forwarded-for"] == headers["x-real-ip"] == source, case
            assert headers["x-forwarded-proto"] == ("https" if tls else "http"), case
            assert headers["x-forwarded-port"] == ("443" if tls else "80"), case
            assert "forwarded" not in headers and "x-plaza-local-peer" not in headers, case
            assert not {"x-matched-path", "x-middleware-test", "x-nextjs-test", "x-invoke-test"} & headers.keys(), case
            if admin:
                assert "plaza_session=merchant" in headers["cookie"], case
            else:
                assert "authorization" not in headers, case
                actual = {value.strip() for value in headers["cookie"].split(";") if value.strip()}
                assert actual == {"a2_device=abc", "a3_member_demo=def", "a5_call_demo=ghi"}, (case, actual)
        finally:
            conn.close()

    for secure in (False, True):
        check("GET", "/?from=card&tab=home", tls=secure)
        check("GET", "/s/shop1", source=OTHER, expected=403, tls=secure)
        for path in ("/admin", "/merchant/stores", "/api/auth/session", "/api/a5/stores/shop1",
                     "/api/c1/studio", "/account", "/agents/content-workspace", "/_gateway/ready",
                     "/api/merchant/shops", "/api/internal/b1/execution", "/api/b1/store-tools"):
            check("GET", path, 404, tls=secure)
    for path in ("/t/ABC123/experience", "/s/shop1/video", "/s/shop1/member", "/s/shop1/manager",
                 "/s/shop1/studio/projects/demo", "/api/shop-map/ABC123", "/api/shop-photos/shop1/pic1",
                 "/api/stores/shop1/share", "/api/stores/entry/ABC123/qr", "/_next/static/chunks/demo.js",
                 "/a5/mic.js", "/api/a2/library/work1/editor/render"):
        check("GET", path)
    for path in ("/api/generate", "/api/shop-visits/ABC123", "/api/a2/assets", "/api/a5/call", "/api/a5/turn"):
        check("POST", path)
    check("GET", "/api/a2/projects?contentScope=customer")
    check("HEAD", "/api/a2/assets/demo")
    check("PATCH", "/api/a3/cards/ABC123")
    check("DELETE", "/api/a2/library/work1")
    for method, path in (("POST", "/s/shop1"), ("GET", "/api/a5/call"), ("PUT", "/api/a3/cards/ABC123"),
                         ("GET", "/api/a2/library?contentScope=merchant"), ("POST", "/api/internal/b1/execution")):
        check(method, path, 404)
    check("GET", "/admin", 404, source=ADMIN)
    check("GET", "/admin", 302, tls=True, source=ADMIN)
    check("GET", "/merchant/stores", tls=True, source=ADMIN, admin=True)
    check("GET", "/_gateway/ready", tls=True, host="localhost", source="127.0.0.1")
    check("GET", "/", tls=True, host="localhost", source="127.0.0.1", admin=True)
    check("POST", "/api/internal/b1/execution", 404, tls=True, source=ADMIN)


def run() -> None:
    """只给测试容器挂载仓库模板和测试脚本，退出时连同临时证书一起删除。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--caddy", help="默认沿用 compose.edge.yaml 固定的镜像")
    parser.add_argument("--python", default="python:3.13-slim-bookworm")
    args = parser.parse_args()
    script = Path(__file__).resolve()
    config = script.parents[2] / "deploy/config/Caddyfile.edge"
    network = {"PLAZA_LAN_IP": EDGE, "PLAZA_LAN_CIDR": "127.27.1.0/24", "PLAZA_LAN_ADMINS": ADMIN + "/32"}
    image = args.caddy or subprocess.check_output([
        "docker", "compose", "--env-file", "/dev/null", "-f", str(config.parents[1] / "compose.edge.yaml"),
        "config", "--images", "caddy",
    ], text=True, env={**os.environ, **network}).strip()
    docker = ["docker", "run", "--pull=never", "--read-only", "--cap-drop=ALL",
              "--security-opt=no-new-privileges", "--tmpfs=/tmp", "--user", f"{os.getuid()}:{os.getgid()}"]
    cid = subprocess.check_output([
        *docker, "-d", "--network=none", "--cap-add=NET_BIND_SERVICE",
        "--tmpfs=/config:mode=1777", "--tmpfs=/data:mode=1777",
        *(f"--env={key}={value}" for key, value in network.items()),
        "--mount", f"type=bind,src={config},dst=/etc/caddy/Caddyfile,readonly", image,
    ], text=True).strip()
    try:
        for _ in range(50):
            cert = subprocess.run(["docker", "exec", cid, "cat", "/data/caddy/pki/authorities/local/root.crt"],
                                  capture_output=True)
            if cert.returncode == 0 and cert.stdout:
                break
            time.sleep(.1)
        else:
            subprocess.run(["docker", "logs", "--tail", "15", cid])
            raise RuntimeError("临时 Caddy 未完成签发，检查模板和镜像")
        # 就绪探针用镜像自带的 wget，只依赖回环入口，业务站点仍未启动。
        subprocess.run(["docker", "exec", cid, "wget", "--no-check-certificate", "-O", "/dev/null",
                        "https://127.0.0.1/_gateway/ready"], check=True, timeout=5)
        subprocess.run([*docker, "--rm", "-i", "--network=container:" + cid,
                        "--mount", f"type=bind,src={script},dst=/verify.py,readonly",
                        args.python, "python", "-I", "/verify.py", "--inside"], input=cert.stdout, check=True)
        print("门店网关的顾客、管理、网段、请求头与流式代理检查通过")
    finally:
        subprocess.run(["docker", "rm", "-fv", cid], stdout=subprocess.DEVNULL)


if __name__ == "__main__":
    if sys.argv[1:] == ["--inside"]:
        with ThreadingHTTPServer(("127.0.0.1", 3189), Web) as server:
            threading.Thread(target=server.serve_forever, daemon=True).start()
            verify()
    else:
        run()
