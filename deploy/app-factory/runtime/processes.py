"""按需唤醒应用的独立 SQLPage 进程，只通过各自的 Unix 套接字转发受限请求。"""

import http.client
import logging
import socket
import subprocess
import sys
import threading
import time
from dataclasses import dataclass
from pathlib import Path
from urllib.parse import quote

from project import PAGE, Fault, require

MAX_PAGE = 1024 * 1024
MAX_ACTIVE = 5
IDLE_SECONDS = 90
JAIL = Path(__file__).resolve().with_name("jail.py")


class PrivateConnection(http.client.HTTPConnection):
    """禁止网络地址解析，只能连接分配给本版本的固定路径。"""

    def __init__(self, address: Path) -> None:
        super().__init__("localhost", timeout=5)
        self.address = str(address)

    def connect(self) -> None:
        """覆盖 HTTP 库默认的 TCP 拨号。"""
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.settimeout(self.timeout)
        self.sock.connect(self.address)


@dataclass
class Instance:
    """一个独立进程由注册表锁管理，执行请求时持有使用权。"""
    child: subprocess.Popen
    used: float
    busy: bool


class Pool:
    """同一版本单实例，限制同时活跃进程数。仅回收当前没有请求的进程。"""

    def __init__(self, binary: Path) -> None:
        self.binary = str(binary.resolve(strict=True))
        self.lock = threading.Lock()
        self.active: dict[Path, Instance] = {}

    def _stop(self, directory: Path) -> None:
        """调用方已持有注册表锁。停止没有在途请求或已超时的实例。"""
        instance = self.active.pop(directory, None)
        if instance:
            instance.child.kill()
            instance.child.wait(2)

    def discard(self, directory: Path) -> None:
        """显式清除失败副本或不再引用的版本。"""
        with self.lock:
            self._stop(directory)

    def reap(self, final: bool = False) -> None:
        """回收崩溃或闲置进程；停服时收回全部应用进程。"""
        with self.lock:
            for directory, instance in list(self.active.items()):
                if final or not instance.busy and (
                    time.monotonic() - instance.used > IDLE_SECONDS or instance.child.poll() is not None
                ):
                    self._stop(directory)

    def _borrow(self, directory: Path) -> Instance:
        """调用方已持有版本互斥锁。满载时优先换出最久未使用的实例。"""
        with self.lock:
            app = self.active.get(directory)
            if app and app.child.poll() is None:
                app.busy = True
                return app
            self._stop(directory)
            if len(self.active) >= MAX_ACTIVE:
                idle = [(x.used, p) for p, x in self.active.items() if not x.busy]
                require(idle, "门店应用正在繁忙，请稍后重试。")
                self._stop(min(idle)[1])
            (directory / "data/app.sock").unlink(missing_ok=True)
            process = subprocess.Popen(
                [sys.executable, "-I", "-B", str(JAIL), self.binary], cwd=directory / "www",
                stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                env={}, close_fds=True, start_new_session=True,
            )
            instance = Instance(process, time.monotonic(), True)
            self.active[directory] = instance
            return instance

    def request(self, directory: Path, project: dict, path: str, method: str = "GET", body: str = "") -> dict:
        """只接收已登记的平面页面和 URL 编码表单。上游没有广场 Cookie、请求头与控制凭据。"""
        require(method in ("GET", "POST") and isinstance(path, str) and len(path) <= 8192, "页面请求无效。")
        require(isinstance(body, str) and len(body.encode()) <= 128 * 1024 and (not body or method == "POST"),
                "表单内容无效或过大。")
        file, sep, query = path.partition("?")
        name = "index.sql" if file == "/" else file[1:]
        if not file.startswith("/") or not PAGE.fullmatch(name) or name not in project["files"]:
            return {"status": 404, "type": "text/plain", "body": "应用页面不存在。"}
        if method == "GET" and name in project["writes"]:
            return {"status": 405, "type": "text/plain", "body": "请从应用内的表单提交。"}
        target = file + sep + quote(query, safe="&=%+-._~")
        instance = self._borrow(directory)
        conn = PrivateConnection(directory / "data/app.sock")
        try:
            start = time.monotonic()
            while True:
                require(instance.child.poll() is None, "应用进程未正常启动，请检查运行环境。")
                try:
                    conn.connect()
                    break
                except (FileNotFoundError, ConnectionRefusedError):
                    conn.close()
                    require(time.monotonic() - start < 3, "启动应用超时。")
                    time.sleep(0.015)
            headers = {"Connection": "close"}
            if method == "POST":
                headers["Content-Type"] = "application/x-www-form-urlencoded"
            conn.request(method, target, body.encode() if method == "POST" else None, headers)
            response = conn.getresponse()
            content = bytearray()
            while chunk := response.read1(65536):
                require(len(content) + len(chunk) <= MAX_PAGE, "页面内容过多，请缩小查询范围。")
                require(time.monotonic() - start <= 8, "页面执行超时。")
                content.extend(chunk)
            result = {"status": response.status, "body": content.decode("utf8", "replace"),
                      "type": response.getheader("content-type", "text/plain")}
            # SQLPage 开始流式输出后遇到数据库错误，可能无法再改变 HTTP 状态码。
            if b'class="sqlpage-error-description"' in content:
                result["status"] = 500
            redirect = response.getheader("location")
            if redirect:
                result["location"] = redirect
            return result
        except (OSError, http.client.HTTPException, Fault) as error:
            self.discard(directory)
            logging.warning("实例异常终止 %s", type(error).__name__)
            if isinstance(error, Fault):
                raise
            raise Fault("应用处理超时或中断。请先核实结果再重试。") from error
        finally:
            conn.close()
            with self.lock:
                instance.busy = False
                instance.used = time.monotonic()
