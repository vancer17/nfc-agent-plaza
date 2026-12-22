"""实时预览的短票据与撤权。仅从同账号受控套接字接受工作台确认过的门店权限。"""

import asyncio
import hashlib
import json
import os
import re
import secrets
import sqlite3
import stat
import time
from dataclasses import dataclass, field
from pathlib import Path
from urllib.parse import urlsplit

from camera_edge.config import private_dir
from camera_edge.operations import operate

from .bridge import Bridge, Reply, _unique, failure


@dataclass(frozen=True, slots=True)
class Grant:
    """本次连接固定的观看范围，配对修改后须断开重新核验。"""

    proof: str
    shop: str
    channels: frozenset[str]
    heat: bool
    end: float
    operate: bool = False
    binding: str = ""
    actions: frozenset[str] = frozenset()
    # 滚动登录的空闲截止时间可以延长，续期本身不改变画面范围。
    idle: float = field(default=0., compare=False)
    analyze: bool = False  # 查看行人框独立授权，普通预览和设备操作均不隐含此权限。

    @property
    def key(self) -> tuple[str, str]:
        """同一浏览器的不同门店分别续租。旧配对本身已经绑定单店。"""
        return self.proof, self.shop if self.binding else ""


class Access:
    """单事件循环管理一次性票据，复用一个只读连接监视命令行与网页撤权。"""

    def __init__(self, bridge: Bridge, path: Path, directory: Path, origin: str) -> None:
        """同源入口必须使用 HTTPS，回环调试例外。授权库允许在首个配对时建立。"""
        target = urlsplit(origin)
        if (not target.hostname or target.username is not None or origin != f"{target.scheme}://{target.netloc}"
                or not (target.scheme == "https" or (target.scheme == "http"
                        and target.hostname in ("localhost", "127.0.0.1", "::1"))) or bridge.install is not None):
            raise PermissionError
        private_dir(directory)
        self.origin, self.host = origin, target.netloc
        self.name = "__Host-plazaMonitor" if target.scheme == "https" else "plazaMonitorLocal"
        self.account = "__Host-plazaAccount" if target.scheme == "https" else "plazaAccountLocal"
        self.bridge, self.path = bridge, str(path)
        self.database = directory / "monitor.sqlite"
        self.tickets: dict[str, tuple[float, str, str]] = {}
        self.leases: dict[tuple[str, str], tuple[float, float]] = {}
        self.db: sqlite3.Connection | None = None
        self.inode: tuple[int, int] | None = None
        self.version = -1

    def _accounts(self) -> bool:
        """安装本地账户库后不再接受旧商家配对。缺表或读取错误不能回退到演示权限。"""
        return self._open().execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='account_sessions'").fetchone() is not None

    def proof(self, cookies: list[str]) -> str:
        """只读取一个当前模式的凭据，不转发原文。安装任务不能订阅媒体。"""
        try:
            name = self.account if self.database.exists() and self._accounts() else self.name
        except (OSError, sqlite3.Error) as exc:
            raise PermissionError from exc
        tokens = [v.strip().partition("=")[2] for line in cookies for v in line.split(";")
                  if v.strip().partition("=")[0] == name]
        if len(tokens) != 1 or not re.fullmatch("[A-Za-z0-9_-]{43}", tokens[0]):
            raise PermissionError
        return hashlib.sha256(tokens[0].encode()).hexdigest()

    async def dispatch(self, line: bytes) -> tuple[bytes, Reply | None]:
        """仅管理操作进入工作线程检查运行授权和写设备文件，续租沿用原控制循环。"""
        if not re.search(rb'"op"\s*:\s*"device"', line):
            return self.local(line)
        return line, await asyncio.to_thread(self._operate, line)

    def _operate(self, line: bytes) -> Reply:
        """二次核对真实站点、门店、机位、修订和独立操作授权，拒绝来自安装任务的控制。"""
        access = Access(self.bridge, Path(self.path), self.database.parent, self.origin)
        try:
            data = json.loads(line, object_pairs_hook=_unique)
            plan = self.bridge.plan
            fields = {"shop", "gateway", "op", "proof", "store", "channel", "version", "revision", "action"}
            if (not isinstance(data, dict) or data.keys() - {"code"} != fields
                    or not all(isinstance(v, str) for v in data.values())
                    or data["op"] != "device" or plan.mode != "continuous" or not self.bridge.authorized()
                    or data["gateway"] != plan.gateway or data["shop"] != plan.shop):
                raise PermissionError
            grant = access._grant(data["proof"], data["store"])
            key = data["channel"]
            if (not grant.operate or key not in grant.channels
                    or (grant.binding and data["action"] not in grant.actions)):
                raise PermissionError
            channel = plan.channels[key]
            if channel.version != data["version"]:
                return failure("changed")
            operate(self.bridge.config.parent, key, channel.source, data["action"], data["revision"], data.get("code", ""))
            return Reply({"ok": True})
        except PermissionError:
            return failure("denied")
        except (ValueError, OSError, TypeError, KeyError, RecursionError, sqlite3.Error):
            return failure("changed")
        finally:
            access.close()

    def local(self, line: bytes) -> tuple[bytes, Reply | None]:
        """复用已核验 UID 的本机目录请求续约。票据不经 URL、磁盘或其他进程缓存。"""
        try:
            data = json.loads(line, object_pairs_hook=_unique)
        except (ValueError, RecursionError):
            return line, None
        if not isinstance(data, dict) or data.get("op") not in ("list", "ticket") or "proof" not in data:
            return line, None
        proof = data.pop("proof")
        scope = {"shop": self.bridge.plan.shop, "gateway": self.bridge.plan.gateway, "op": data["op"]}
        if not isinstance(proof, str) or not re.fullmatch("[a-f0-9]{64}", proof) or not self.bridge.authorized():
            return line, failure("denied")
        store = data.pop("store", None)
        if data == scope and data["op"] == "list":
            if store is not None and (not isinstance(store, str) or not re.fullmatch("[A-Za-z0-9_-]{1,90}", store)):
                return line, failure("denied")
            key = proof, store or ""
            lease, idle = self.leases.get(key, (0., 0.))
            if lease > time.monotonic():
                self.leases[key] = time.monotonic() + 25, idle
            return json.dumps(data).encode(), None
        if (data != scope or data["op"] != "ticket" or not isinstance(store, str)
                or not re.fullmatch("[A-Za-z0-9_-]{1,90}", store)):
            return line, failure("denied")
        self.expire()
        if len(self.tickets) >= 128:
            return line, failure("unavailable")
        ticket = secrets.token_urlsafe(32)
        self.tickets[ticket] = time.monotonic() + 15, proof, store
        return line, Reply({"ok": True, "ticket": ticket})

    def expire(self) -> None:
        """按单调时钟回收未兑换票据和失联浏览器的门店租约。"""
        now = time.monotonic()
        self.tickets = {key: value for key, value in self.tickets.items() if value[0] > now}
        self.leases = {key: value for key, value in self.leases.items() if value[0] > now}

    def close(self) -> None:
        """释放只读句柄，失去可信数据源时令所有现有租约失效。"""
        if self.db is not None:
            self.db.close()
        self.db = None
        self.inode = None
        self.version = -1
        self.leases.clear()
        self.tickets.clear()

    def _open(self) -> sqlite3.Connection:
        """权限库必须是当前用户独占的常规文件，原子替换或路径异常立即停发。"""
        private_dir(self.database.parent)
        info = self.database.lstat()
        identity = (info.st_dev, info.st_ino)
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
                or info.st_nlink != 1 or self.inode not in (None, identity)):
            raise PermissionError
        if self.db is None:
            self.db = sqlite3.connect(self.database.as_uri() + "?mode=ro", uri=True, timeout=.025)
            self.inode = identity
        return self.db

    def _grant(self, proof: str, shop: str) -> Grant:
        """校验所有受信绑定，不能用另一门店、网关或安装任务的凭据订阅。"""
        now = time.time() * 1000
        if self._accounts():
            row = self._open().execute(
                "SELECT p.binding,s.absolute,b.id,s.expires FROM monitor_previews p "
                "JOIN account_sessions s ON s.id=p.session_id "
                "JOIN monitor_bindings b ON b.origin=p.origin AND b.shop=p.shop AND b.id=p.binding_id "
                "WHERE s.token=? AND p.shop=? AND p.origin=? AND s.expires>? AND s.absolute>?",
                (proof, shop, self.origin, now, now)).fetchone()
        else:
            row = self._open().execute(
                "SELECT binding,expires,'',expires FROM grants WHERE token=? AND shop=? AND origin=? AND expires>?",
                (proof, shop, self.origin, now)).fetchone()
        if not row:
            raise PermissionError
        data = json.loads(row[0], object_pairs_hook=_unique)
        if (not isinstance(data, dict) or data.get("edgeShop") != self.bridge.plan.shop
                or data.get("gateway") != self.bridge.plan.gateway or data.get("shop") != shop
                or data.get("socket") != self.path or data.get("install", False) is not False
                or not isinstance(data.get("channels"), list) or type(row[1]) is not int
                or not all(isinstance(k, str) for k in data["channels"])):
            raise PermissionError
        actions = data.get("actions", [])
        if (not isinstance(actions, list) or not all(isinstance(action, str) for action in actions)
                or not isinstance(row[2], str) or type(row[3]) is not int):
            raise PermissionError
        permitted = bool(actions) if row[2] else data.get("manage") is True
        return Grant(proof, shop, frozenset(data["channels"]).intersection(self.bridge.views),
                     data.get("heat") is True, row[1] / 1000,
                     permitted and data.get("operate") is True, row[2], frozenset(actions), row[3] / 1000,
                     analyze=bool(row[2]) and data.get("analyze") is True)

    def redeem(self, proof: str, ticket: object) -> Grant:
        """票据一次使用，兑换时再次读取真实配对并绑定 HttpOnly Cookie。"""
        if not isinstance(ticket, str):
            raise PermissionError
        entry = self.tickets.pop(ticket, None)
        if not entry or entry[0] <= time.monotonic() or not secrets.compare_digest(proof, entry[1]):
            raise PermissionError
        grant = self._grant(proof, entry[2])
        self.leases[grant.key] = time.monotonic() + 25, grant.idle
        return grant

    def valid(self, grant: Grant) -> bool:
        """媒体交付只读内存，不执行 SQL。"""
        lease, idle = self.leases.get(grant.key, (0., 0.))
        return time.time() < min(grant.end, idle) and time.monotonic() < lease

    def revoked(self, active: set[Grant]) -> set[Grant]:
        """每轮只取一次数据库版本，外部提交后每份活跃配对仅复查一次。"""
        self.expire()
        if not active:
            return set()
        try:
            version = self._open().execute("PRAGMA data_version").fetchone()[0]
            changed, self.version = self.version != version, version
            denied = set()
            for grant in active:
                try:
                    if changed:
                        current = self._grant(grant.proof, grant.shop)
                        if current != grant:
                            denied.add(grant)
                            continue
                        if grant.key in self.leases:
                            self.leases[grant.key] = self.leases[grant.key][0], current.idle
                    if not self.valid(grant):
                        denied.add(grant)
                except (PermissionError, ValueError, TypeError, RecursionError):
                    denied.add(grant)
            return denied
        except (OSError, ValueError, sqlite3.Error):
            self.close()
            return active
