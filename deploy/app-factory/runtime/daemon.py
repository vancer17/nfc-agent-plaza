"""AI 应用工厂的私有运行入口。Web 独占身份与发布指针，此进程独占工程文件及 SQLite 数据。"""

import argparse
import fcntl
import json
import logging
import os
import secrets
import shutil
import signal
import socketserver
import threading
import time
from contextlib import contextmanager
from http.server import BaseHTTPRequestHandler
from pathlib import Path
from typing import Iterator

from processes import Pool
from project import REFERENCE, Fault, inspect, managed_page, manifest, prepare, require

MAX_MESSAGE = 4 << 20
GRACE_SECONDS = 7200


def sync(path: Path) -> None:
    """在把候选引用返回给外层事务前，确保持久化目录项与不可变项目。"""
    descriptor = os.open(path, os.O_RDONLY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


class Runtime:
    """以随机版本号隔离数据目录。版本锁覆盖读写、备份和回收，禁止在途写入被截断。"""

    def __init__(self, root: Path, binary: Path) -> None:
        self.root = root.resolve()
        self.pool = Pool(binary)
        self.locks = [threading.RLock() for _ in range(257)]
        self.creating = threading.BoundedSemaphore(2)

    @contextmanager
    def hold(self, ref: str) -> Iterator[Path]:
        """检查固定格式引用，串行处理同一版本的写入、快照与删除。"""
        require(isinstance(ref, str) and REFERENCE.fullmatch(ref), "应用版本标识无效。")
        lock = self.locks[int(ref[:8], 16) % len(self.locks)]
        require(lock.acquire(timeout=6), "应用正在写入，请稍后重试。")
        try:
            directory = self.root / ref
            require(directory.is_dir() and not directory.is_symlink(), "应用版本不可用。")
            yield directory
        finally:
            lock.release()

    def read(self, directory: Path, live: bool | None = None) -> dict:
        """复核项目摘要与作用域；读回页面、测试数据的操作只能访问试用版本。"""
        saved = json.loads((directory / "manifest.json").read_text(encoding="utf8"))
        require(live is None or saved["live"] is live, "应用环境不匹配。")
        value = manifest(saved["files"], saved["live"])
        require(saved == value, "应用版本摘要不一致。")
        for name in saved["files"]:
            if "/" not in name:
                content = (directory / "www" / name).read_bytes()
                require(content == managed_page(saved, name), "已保存页面与版本摘要不一致。")
        return value

    def build(self, request: dict, live: bool) -> dict:
        """草稿从草稿复制，营业版从最新营业库复制，绝不在两种环境间复制记录。"""
        if live:
            with self.hold(request.get("draft")) as draft:
                saved = self.read(draft, False)
                require(request.get("digest") == saved["digest"], "草稿已发生变化，请重新检查。")
                files = saved["files"]
        else:
            files = request.get("files")
        project = manifest(files, live)
        seed = "" if live else request.get("seed", "")
        ref = secrets.token_hex(16)
        directory = self.root / ref
        directory.mkdir(mode=0o700)
        try:
            if "base" in request:
                with self.hold(request["base"]) as base:
                    previous = self.read(base, live)
                    prepare(directory, project, base, previous["files"], seed)
            else:
                prepare(directory, project, None, {}, seed)
            for path in directory.rglob("*"):
                sync(path)
            sync(directory)
            sync(self.root)
            if live:
                result = self.pool.request(directory, project, "/")
                require(200 <= result["status"] < 300 and "text/html" in result["type"],
                        "营业版首页未能正常打开，保留原版本。")
            return {"ref": ref, "digest": project["digest"]}
        except BaseException:
            self.pool.discard(directory)
            shutil.rmtree(directory)
            raise

    def prune(self, keep: list[str]) -> int:
        """回收从目录中移除且超过宽限期的版本，排除正在启动的候选库。"""
        require(isinstance(keep, list) and all(isinstance(v, str) and REFERENCE.fullmatch(v) for v in keep),
                "目录引用快照格式错误。")
        retained = set(keep)
        removed = 0
        now = time.time()
        for entry in self.root.iterdir():
            if entry.name in retained or not REFERENCE.fullmatch(entry.name):
                continue
            try:
                with self.hold(entry.name) as folder:
                    if now - folder.stat().st_mtime > GRACE_SECONDS:
                        self.pool.discard(folder)
                        shutil.rmtree(folder)
                        removed += 1
            except (Fault, FileNotFoundError):
                continue
        return removed

    def dispatch(self, op: str, request: dict) -> object:
        """私有接口只接受版本级操作，不提供执行程序、SQL 或访问任意路径的命令。"""
        if op in ("/build", "/publish"):
            require(self.creating.acquire(timeout=3), "应用工厂正在准备其他版本，请稍后再试。")
            try:
                return self.build(request, op == "/publish")
            finally:
                self.creating.release()
        if op == "/prune":
            return self.prune(request.get("keep"))
        with self.hold(request.get("ref")) as directory:
            project = self.read(directory, None if op == "/request" else False)
            if op == "/read":
                return project["files"]
            if op == "/request":
                return self.pool.request(directory, project, request.get("path"),
                                         request.get("method", "GET"), request.get("body", ""))
            if op == "/inspect":
                return inspect(directory, request.get("table"))
            if op == "/drop":
                self.pool.discard(directory)
                shutil.rmtree(directory)
                return None
        raise Fault("运行请求无效。")


class Handler(BaseHTTPRequestHandler):
    """有界 JSON 请求。异常日志不记录请求体、业务行或 SQL。"""

    def log_message(self, *args) -> None:
        """禁用 HTTP 默认访问日志，避免上报业务请求细节。"""

    def do_POST(self) -> None:
        """拒绝超大输入和响应，仅向管理端返回受控错误。"""
        try:
            size = int(self.headers.get("content-length", 0))
            require(0 < size <= MAX_MESSAGE, "运行请求过大。")
            request = json.loads(self.rfile.read(size))
            require(isinstance(request, dict), "请求格式无效。")
            output = self.server.runtime.dispatch(self.path, request)
            body = json.dumps(output, ensure_ascii=False, allow_nan=False).encode()
            require(len(body) <= MAX_MESSAGE, "应用返回内容过大。")
            status = 200
        except Fault as error:
            status = 422
            body = json.dumps({"error": str(error)[:1024]}).encode()
        except Exception as error:
            status = 500
            logging.error("运行服务异常 %s", type(error).__name__)
            body = json.dumps({"error": "应用处理失败，请核实数据后再试。"}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class Server(socketserver.ThreadingMixIn, socketserver.UnixStreamServer):
    """仅监听私有目录。工作线程设置硬上限，停止时等待在途请求完成。"""
    request_queue_size = 32

    def __init__(self, address: Path, runtime: Runtime) -> None:
        self.runtime = runtime
        self.slots = threading.BoundedSemaphore(12)
        super().__init__(str(address), Handler)

    def process_request(self, request, client_address) -> None:
        """慢连接不得无限占用运行资源。"""
        if self.slots.acquire(timeout=1):
            request.settimeout(5)
            super().process_request(request, client_address)
        else:
            request.close()

    def process_request_thread(self, request, client_address) -> None:
        """无论调用是否中断，归还执行槽位。"""
        try:
            super().process_request_thread(request, client_address)
        finally:
            self.slots.release()

    def handle_error(self, request, client_address) -> None:
        """调用方取消连接时，不向日志写入请求或响应。"""
        logging.warning("控制连接已中断")


def main() -> None:
    """校验私有目录、锁定数据卷，启动一个管理进程，定期回收闲置实例。"""
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=Path("/opt/sqlpage"))
    parser.add_argument("--socket", type=Path, default=Path("/run/factory-sql/control.sock"))
    parser.add_argument("--data", type=Path, default=Path("/var/lib/factory-sql"))
    args = parser.parse_args()
    os.umask(0o077)
    logging.basicConfig(format="[应用工厂] %(message)s", level=logging.INFO)
    for path in (args.data, args.socket.parent):
        require(path.is_dir() and not path.is_symlink() and path.stat().st_uid == os.getuid()
                and not path.stat().st_mode & 0o077, "请为套接字和数据分别提供 0700 的私有目录。")
    stopping = threading.Event()

    def stop(_signum: int, _frame) -> None:
        """停服时不再接受新调用。"""
        stopping.set()

    signal.signal(signal.SIGTERM, stop)
    signal.signal(signal.SIGINT, stop)
    with (args.data / "owner.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if args.socket.is_socket():
            args.socket.unlink()
        runtime = Runtime(args.data, args.binary)
        with Server(args.socket, runtime) as server:
            logging.info("SQLPage 运行服务已启动")
            server.timeout = 1
            while not stopping.is_set():
                server.handle_request()
                runtime.pool.reap()
        runtime.pool.reap(final=True)
        args.socket.unlink(missing_ok=True)
        logging.info("SQLPage 运行服务已停止")


if __name__ == "__main__":
    main()
