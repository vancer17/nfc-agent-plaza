"""只接受同机工作台私有 Unix 套接字命令，不向门店网络发布管理接口。"""

import json
import os
import re
import signal
import socket
import socketserver
import sys
import threading
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from tempfile import TemporaryDirectory

from ..capture.service import read_private
from ..site_config import load_yaml
from .admission import DeviceError, Network
from .client import ClientError
from .manager import Manager
from .media import MediaError


class Handler(BaseHTTPRequestHandler):
    """每条连接仅处理一条有界命令，丢弃 HTTP 调试信息。"""

    def setup(self) -> None:
        self.request.settimeout(5)
        super().setup()

    def log_message(self, *args) -> None:
        """请求内容和上游地址不得进入日志。"""

    def do_GET(self) -> None:
        """健康检查不依赖摄像头在线，也不主动发起取流。"""
        self.send_response(204 if self.path == "/health" else 404)
        self.end_headers()

    def do_POST(self) -> None:
        """校验关联门店与会话摘要，只传递允许公开的错误。"""
        status = 200
        try:
            size = int(self.headers.get("Content-Length", "0"))
            if self.path != "/command" or not 1 <= size <= 32768:
                raise DeviceError("命令格式无效。")
            data = json.loads(self.rfile.read(size))
            manager = self.server.manager
            if data["shopId"] != manager.shop or not re.fullmatch("[0-9a-f]{64}", data["session"]):
                raise DeviceError("门店与边缘主机绑定不匹配。", 403)
            result = manager.handle(data["command"], data["session"])
        except (DeviceError, ClientError, MediaError) as error:
            status, result = getattr(error, "status", 422), {"error": str(error)}
        except Exception as error:
            print("设备命令未完成 " + type(error).__name__, file=sys.stderr, flush=True)
            status, result = 503, {"error": "设备服务暂不可用，请检查网络和配置。"}
        raw = json.dumps(result, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


class Server(socketserver.ThreadingUnixStreamServer):
    """仅允许站点服务所属账号连接。"""

    daemon_threads = True
    manager: Manager

    def handle_error(self, request, client_address) -> None:
        """客户端断开不打印可能包含请求内容的堆栈。"""


def main() -> None:
    """从部署绑定读取私网和门店，独立恢复已登记的标准设备。"""
    os.umask(0o077)
    config = Path(os.environ["PLAZA_MONITOR_CONFIG"])
    file = config.with_name("devices.sock")
    if "--health" in sys.argv:
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
            probe.settimeout(2)
            probe.connect(str(file))
            probe.sendall(b"GET /health HTTP/1.0\r\n\r\n")
            if b" 204 " not in probe.recv(256):
                raise SystemExit(1)
        return
    site = load_yaml(Path(os.environ["PLAZA_CONFIG_FILE"]))["monitor"]["site"]
    shop = site["shopId"]
    if not re.fullmatch("[A-Za-z0-9_-]{1,90}", shop) or any(s["shopId"] != shop for s in read_private(config)["sources"]):
        raise ValueError("门店绑定无效")
    network = Network(
        os.environ.get("PLAZA_MONITOR_BIND") or site.get("lanRtsp", {}).get("bind"),
        home=os.environ.get("PLAZA_MONITOR_HOME_NETWORK", ""),
        home_id=os.environ.get("PLAZA_MONITOR_HOME_ID", ""),
        current_id=os.environ.get("PLAZA_MONITOR_NETWORK_ID", ""),
    )
    private = Path("/run/secrets/monitor-devices")
    if private.is_symlink() or private.stat().st_mode & 0o077 or private.stat().st_uid != os.getuid():
        raise PermissionError("设备登记目录必须私有")
    stopped = threading.Event()

    def stop(*_: object) -> None:
        """由主循环回收子进程和套接字。"""
        stopped.set()

    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, stop)
    with TemporaryDirectory(prefix="devices-") as temporary:
        manager = Manager(shop, network, config, private, Path(temporary))
        if file.is_socket():
            file.unlink()
        try:
            with Server(str(file), Handler) as server:
                file.chmod(0o600)
                server.manager = manager
                worker = threading.Thread(target=server.serve_forever, daemon=True)
                worker.start()
                try:
                    while not stopped.wait(5):
                        try:
                            manager.check()
                        except Exception as error:
                            print("设备中继待恢复 " + type(error).__name__, file=sys.stderr, flush=True)
                finally:
                    server.shutdown()
        finally:
            file.unlink(missing_ok=True)
            manager.close()


if __name__ == "__main__":
    main()
