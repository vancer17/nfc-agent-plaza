"""门店边缘监督进程。仅开放同用户 Unix 套接字，独立管理每个通道的授权与代次。"""

import asyncio
import fcntl
import json
import logging
import os
import signal
import socket
import struct
import time
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

from .changes import watch_directory
from .client import native_length
from .config import Access, Settings, check_gateway, inspect_bindings, private_dir
from .operations import read_state
from .policy import Budget, cpu_percent, cpu_ticks, service_usage
from .recovery import InventoryPool, Recovery
from .session import Session

LOG = logging.getLogger("edge")


class Service:
    """维护通道任务与资源保护状态，任何订阅者都只能查询最新快照。"""

    def __init__(self, config: Settings, binary: Path) -> None:
        """装配独立的通道状态，不在启动入口连接未授权设备。"""
        self.config = config
        self.budget = Budget()
        self.inventory = InventoryPool(binary)
        self.channels = {
            key: Session(config, channel, binary, self.budget)
            for key, channel in config.channels.items()
        }
        self.tasks: dict[str, asyncio.Task[None]] = {}
        self.retiring: dict[str, asyncio.Task[None]] = {}
        self.access: dict[str, Access] = {}
        self.restarts: dict[str, str] = {}
        self.cpu: float | None = None
        self.resources: dict[str, float] | None = None
        self.started = time.monotonic()
        self.clients = 0
        self.native_clients = 0
        self.stop = asyncio.Event()
        self.changed = asyncio.Event()
        self.changed.set()

    def _wake(self, task: asyncio.Task[None]) -> None:
        """在退出清理完成后复核绑定，允许替换后的任务及时启动。

        :param task: 刚结束的通道任务。
        :returns: 无。
        """
        self.changed.set()

    async def sync(self) -> None:
        """复核最新授权。撤销或替换授权时先使旧帧失效，再回收任务并开启新代次。"""
        for key, prior in list(self.retiring.items()):
            if prior.done():
                await asyncio.gather(self.retiring.pop(key), return_exceptions=True)
        # 读快照和比较版本之间不能挂起，避免另一通道刚提交的地址被旧快照误判为撤销。
        for key, value in inspect_bindings(self.config).items():
            if key in self.retiring:
                continue
            policy = read_state(self.config.home, key)
            if not policy.enabled and value.state != "unbound":
                value = Access("disabled")
            if self.access.get(key) == value and self.restarts.get(key, "") == policy.restart:
                continue
            task = self.tasks.pop(key, None)
            if task:
                self.channels[key].clear_binding("revoked")
                self.access.pop(key, None)
                task.cancel()
                self.retiring[key] = task
                continue
            self.access[key] = value
            self.restarts[key] = policy.restart
            session = self.channels[key]
            session.error = ""
            if value.state == "bound":
                if session.channel.recovery:
                    session.recovery = Recovery(self.inventory, self.config, key, self.access)
                self.tasks[key] = asyncio.create_task(session.run(value.data), name=key)
                self.tasks[key].add_done_callback(self._wake)
            else:
                session.clear_binding(value.state)
        for key, task in self.tasks.items():
            if task.done() and task.exception() is not None:
                raise RuntimeError(f"{key} 的监督任务意外退出") from task.exception()

    def query(self, data: dict[str, object]) -> tuple[dict[str, object], bytes]:
        """查询公开健康状态或单帧。只处理固定请求，不透传上游配置。"""
        channel = data.get("channel")
        after = data.get("after", "")
        if channel == "":
            return {
                "ok": True, "cpu_percent": self.cpu, "budget_level": self.budget.level,
                "service_usage": self.resources,
                "uptime_s": int(time.monotonic() - self.started),
                "channels": {key: session.status() for key, session in self.channels.items()},
            }, b""
        if not isinstance(channel, str) or channel not in self.channels or not isinstance(after, str):
            return {"ok": False, "reason": "unknown_channel"}, b""
        detail = data.get("detail", False)
        if not isinstance(detail, bool):
            return {"ok": False, "reason": "invalid_request"}, b""
        return self.channels[channel].snapshot(after, detail)

    async def _subscribe(self, data: dict[str, object], reader: asyncio.StreamReader,
                         writer: asyncio.StreamWriter) -> None:
        """共享一张最新帧，单个读者超过发送期限即断开，源变化时重新握手。

        :param data: 期望的输入身份、格式及起始游标。
        :param reader: 用于感知断开或非法后续命令的读端。
        :param writer: 已核验对端身份的连接。
        :returns: 无。
        """
        key, mode, after = data.get("channel_id"), data.get("format"), data.get("after")
        session = self.channels.get(key) if isinstance(key, str) else None
        if not session or mode not in ("native", "detail", "standard") or not isinstance(after, str):
            return
        native, detail = mode == "native", mode == "detail"
        if native:
            width, height = data.get("source_width"), data.get("source_height")
            if type(width) is not int or type(height) is not int:
                return
            native_length(width, height)
        session.source_subscribers += int(native)
        session.detail_subscribers += int(detail)
        epoch = session.epoch
        disconnected = asyncio.create_task(reader.read(1))
        try:
            while not self.stop.is_set() and session.latest and session.epoch == epoch and not disconnected.done():
                meta = session.latest[0]
                if any(data.get(k) != meta[k] for k in ("channel_id", "source_id", "source_width", "source_height")):
                    return
                changed = session.changed
                head, pixels = session.snapshot(after, detail, native=native)
                if pixels:
                    writer.write(json.dumps(head, separators=(",", ":")).encode() + b"\n")
                    writer.write(pixels)
                    del pixels
                    await asyncio.wait_for(writer.drain(), .5)
                    after = str(head["cursor"])
                fresh = asyncio.create_task(changed.wait())
                try:
                    await asyncio.wait((fresh, disconnected), return_when=asyncio.FIRST_COMPLETED)
                finally:
                    fresh.cancel()
        finally:
            disconnected.cancel()
            session.source_subscribers -= int(native)
            session.detail_subscribers -= int(detail)
            await asyncio.gather(disconnected, return_exceptions=True)

    async def _status(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """只发送初始目录和状态变化。同一轮多路变化合并为一次最新快照。

        :param reader: 监听断开或重复命令。
        :param writer: 同账号只读连接，慢读者在发送超时后被释放。
        """
        changed = asyncio.Event()
        changed.set()
        for session in self.channels.values():
            session.status_listeners.add(changed)
            session.notify_status()
        disconnected = asyncio.create_task(reader.read(1))
        stopped = asyncio.create_task(self.stop.wait())
        try:
            while not stopped.done() and not disconnected.done():
                changed.clear()
                rows = {key: session.status() for key, session in self.channels.items()}
                writer.write(json.dumps({"channels": rows}, separators=(",", ":")).encode() + b"\n")
                await asyncio.wait_for(writer.drain(), .5)
                update = asyncio.create_task(changed.wait())
                try:
                    await asyncio.wait((update, disconnected, stopped), return_when=asyncio.FIRST_COMPLETED)
                finally:
                    update.cancel()
        finally:
            for session in self.channels.values():
                session.status_listeners.discard(changed)
                session.notify_status()
            disconnected.cancel()
            stopped.cancel()
            await asyncio.gather(disconnected, stopped, return_exceptions=True)

    async def handle(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """同一 UID 可查询快照或按代次订阅，限制连接数和等待时间，隔离慢读者。"""
        self.clients += 1
        try:
            sock = writer.get_extra_info("socket")
            _, uid, _ = struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != os.getuid() or self.clients > 96:
                return
            async with asyncio.timeout(0.5):
                data = json.loads(await reader.readline())
                if not isinstance(data, dict):
                    return
            if data == {"op": "status"}:
                await self._status(reader, writer)
                return
            if data.get("op") == "subscribe":
                await self._subscribe(data, reader, writer)
                return
            async with asyncio.timeout(.5):
                meta, pixels = self.query(data)
                writer.write(json.dumps(meta, separators=(",", ":")).encode() + b"\n")
                if pixels:
                    writer.write(pixels)
                await writer.drain()
        except (OSError, ValueError, RecursionError):
            writer.transport.abort()
        finally:
            self.clients -= 1
            writer.close()

    async def handle_native(self, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """原画幅订阅限定同 UID。每个连接只允许一次登记，断开或再发命令立即终止。"""
        self.native_clients += 1
        session = None
        try:
            peer = writer.get_extra_info("socket")
            _, uid, _ = struct.unpack("iII", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != os.getuid() or self.native_clients > len(self.channels) + 8:
                return
            line = await asyncio.wait_for(reader.readline(), .5)
            if not line.endswith(b"\n") or self.stop.is_set():
                return
            data = json.loads(line)
            if not isinstance(data, dict) or not isinstance(data.get("channel"), str):
                return
            session = self.channels.get(data["channel"])
            if session:
                session.start_native(data, writer)
                await reader.read(1)
        except (OSError, ValueError, RecursionError):
            return
        finally:
            if session:
                session.end_native(writer)
            self.native_clients -= 1
            writer.close()

    @asynccontextmanager
    async def native_listener(self, runtime: Path) -> AsyncIterator[None]:
        """本机原画幅专用入口。资源故障时保留原有分析端服务，不尝试转向网络或外部网关。"""
        private_dir(runtime)
        path = runtime / "native.sock"
        try:
            server = await asyncio.start_unix_server(self.handle_native, path=path, limit=1024, start_serving=False)
        except OSError:
            LOG.warning("本机原画幅订阅暂不可用")
            yield
            return
        try:
            async with server:
                os.chmod(path, 0o600)
                await server.start_serving()
                yield
        finally:
            for session in self.channels.values():
                session.end_native()
            path.unlink(missing_ok=True)

    async def run(self) -> None:
        """驱动授权变更、限流和退出，未绑定通道保持可管理且不连接网络。"""
        baseline = cpu_ticks()
        prior = service_usage()
        last = time.monotonic()
        stopped = asyncio.create_task(self.stop.wait())
        try:
            with watch_directory(self.config.home, self.changed.set):
                while not self.stop.is_set():
                    if self.changed.is_set():
                        self.changed.clear()
                        await self.sync()
                        for session in self.channels.values():
                            session.notify_status(force=True)
                    if time.monotonic() - last >= 5:
                        current = cpu_ticks()
                        self.cpu = round(cpu_percent(baseline, current), 2)
                        usage, now = service_usage(), time.monotonic()
                        self.resources = None
                        if prior and usage:
                            self.resources = {
                                "cpu_cores": round((usage[0] - prior[0]) / ((now - last) * 1e6), 3),
                                "throttled_periods": usage[1] - prior[1],
                                "memory_mib": round(usage[2] / 1048576, 1),
                            }
                        prior, baseline, last = usage, current, now
                        before = self.budget.level
                        worst_age = max(s.age_p95() or 0.0 for s in self.channels.values())
                        self.budget.update(self.cpu, worst_age)
                        if before != self.budget.level:
                            for session in self.channels.values():
                                session.native_budget()
                            LOG.warning("budget=%s cpu_pct=%s", self.budget.level, self.cpu)
                    updated = asyncio.create_task(self.changed.wait())
                    try:
                        await asyncio.wait((updated, stopped), timeout=max(0., last + 5 - time.monotonic()),
                                           return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        updated.cancel()
        finally:
            stopped.cancel()
            for key, task in self.tasks.items():
                self.channels[key].transition("stopping")
                task.cancel()
            await asyncio.gather(*self.tasks.values(), *self.retiring.values(), return_exceptions=True)


async def serve(config: Settings, binary: Path, runtime: Path) -> None:
    """校验网关与运行目录，独占实例锁后启动只对当前账户可用的本地服务。"""
    check_gateway(binary)
    private_dir(runtime, create=True)
    service = Service(config, binary)
    loop = asyncio.get_running_loop()
    path = runtime / "edge.sock"
    with (runtime / "edge.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for sig in (signal.SIGINT, signal.SIGTERM):
            loop.add_signal_handler(sig, service.stop.set)
        if path.is_socket():
            path.unlink()
        server = await asyncio.start_unix_server(service.handle, path=path, limit=1024)
        os.chmod(path, 0o600)
        LOG.info("边缘服务启动 channels=%d", len(config.channels))
        try:
            async with server, service.native_listener(runtime):
                await service.run()
        finally:
            path.unlink(missing_ok=True)
            LOG.info("边缘服务停止")
