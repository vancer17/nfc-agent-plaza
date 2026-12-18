"""门店米家摄像头的地址刷新与恢复。只从原授权清单选址，网络核验和供帧确认分阶段进行。"""

import asyncio
import logging
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

from .config import (
    Access,
    RecoveryPolicy,
    Settings,
    commit_address,
    inspect_bindings,
    validate_binding,
)
from .decoder import MAX_AGE_NS
from .inventory import InventoryError, fetch_inventory, inventory_key, refreshed_source
from .network import PathCheck, inspect_path

LOG = logging.getLogger("edge")

# 同一服务内的相同账号、地区和授权版本共享一次查询，包括暂时失败的结果。
INVENTORY_TTL = 30
# 正常供帧期间只观察地址变化，绝不主动切流。
RECHECK_SECONDS = 300


def _utc() -> str:
    """用 UTC 记录证据时间，过期判断单独使用单调时钟。"""
    return datetime.now(UTC).isoformat()


def _host(data: dict[str, object]) -> str:
    """只从已校验的来源读取主机部分，不输出含账号的 URL。"""
    return urlsplit(str(data["url"])).hostname or ""


@dataclass(frozen=True)
class _Result:
    """短期内存清单。共享查询不向日志、状态或磁盘披露原始内容。"""

    received: str
    devices: object = field(default=None, repr=False)
    error: str = ""


class InventoryPool:
    """按服务实例合并清单查询，单路撤销不会取消同账号其他通道的请求。"""

    def __init__(self, binary: Path) -> None:
        """预留少量网关并发，避免多个失联摄像头同时启动大量进程。"""
        self.binary = binary
        self._slots = asyncio.Semaphore(2)
        self._queries: dict[str, asyncio.Task[_Result]] = {}

    async def _fetch(self, data: dict[str, object]) -> _Result:
        """读取一次厂商清单，失败只缓存固定错误码，不把异常栈和授权留在任务里。"""
        try:
            devices = await asyncio.to_thread(fetch_inventory, self.binary, data)
            return _Result(_utc(), devices)
        except InventoryError as exc:
            return _Result(_utc(), error=exc.code)
        except (OSError, TypeError, ValueError, RecursionError):
            return _Result(_utc(), error="inventory_unavailable")

    async def load(self, data: dict[str, object]) -> _Result:
        """合并在途及最近完成的请求，到期即释放清单，失败时不回用旧结果。"""
        key = inventory_key(data)
        task = self._queries.get(key)
        if task is not None:
            return await asyncio.shield(task)
        # 排队时仍由通道任务负责等待，管理员撤销后不会再启动尚未发出的查询。
        await self._slots.acquire()
        task = self._queries.get(key)
        if task is None:
            task = asyncio.create_task(self._fetch(data))
            self._queries[key] = task
            loop = asyncio.get_running_loop()

            def expire(done: asyncio.Task[_Result]) -> None:
                """从请求结束时开始限频，防止慢请求和瞬时失败引起重入。"""
                self._slots.release()
                loop.call_later(INVENTORY_TTL, self._queries.pop, key, None)

            task.add_done_callback(expire)
        else:
            self._slots.release()
        return await asyncio.shield(task)


@dataclass
class Review:
    """本次核验的私有候选和公开结论。只有显式请求的本机诊断可查看地址差异。"""

    code: str
    checked_utc: str
    changed: bool = False
    path: PathCheck | None = None
    candidate: dict[str, object] = field(default_factory=dict, repr=False)

    def public(self) -> dict[str, object]:
        """只向状态接口报告检查时间、变化标志和固定诊断类别。"""
        return {"code": self.code, "inventory_utc": self.checked_utc, "changed": self.changed,
                "network": self.path.public() if self.path else None}


async def _check_path(data: dict[str, object], policy: RecoveryPolicy) -> PathCheck:
    """仅对清单内的指定目标做本地路由和规则检查，不向局域网探测。"""
    return await asyncio.to_thread(inspect_path, _host(data), policy.mac,
                                   require_firewall=policy.require_firewall)


async def review(
    pool: InventoryPool, config: Settings, key: str, original: Access, *, read_only: bool = False,
) -> Review:
    """核验设备和网络证据，缺失、冲突或撤销一律禁止尝试候选。"""
    policy = config.channels[key].recovery
    if original.state != "bound" or original.data.get("kind") != "xiaomi" or (not policy and not read_only):
        return Review("recovery_disabled", _utc())
    result = await pool.load(original.data)
    if result.error:
        return Review(result.error, result.received)
    try:
        data, mac = refreshed_source(result.devices, original.data)
    except InventoryError as exc:
        return Review(exc.code, result.received)
    if policy is None:
        # 旧版登记也能显式执行只读诊断。清单 MAC 仅用于核对邻居，不视作管理员确认。
        policy = RecoveryPolicy(mac, False)
    elif mac != policy.mac:
        return Review("identity_conflict", result.received)
    changed = _host(data) != _host(original.data)
    try:
        validate_binding(config, key, data, check_address=True)
    except (TypeError, ValueError, OSError, RecursionError):
        return Review("address_conflict", result.received, changed)
    path = await _check_path(data, policy)
    if inspect_bindings(config)[key] != original:
        return Review("binding_changed", result.received)
    code = path.code
    # 非 CS2 场景没有管理员对新端点的规则核验，需有同链路邻居佐证。
    if code == "ready" and changed and not policy.require_firewall and path.neighbor != "match":
        code = "neighbor_unconfirmed"
    return Review(code, result.received, changed, path, data)


async def diagnose(config: Settings, binary: Path, key: str, details: bool) -> dict[str, object]:
    """独立的一次性管理员检查，不开流、不改绑定，也不改变运行服务的重试状态。"""
    if key not in config.channels:
        raise ValueError("通道未登记")
    current = inspect_bindings(config)[key]
    if current.state != "bound":
        return {"ok": False, "channel": key, "code": current.state}
    if current.data.get("kind") != "xiaomi":
        return {"ok": False, "channel": key, "code": "unsupported_source"}
    result = await review(InventoryPool(binary), config, key, current, read_only=True)
    report = {"ok": result.code == "ready", "channel": key, "source": "xiaomi_inventory",
              "automatic": config.channels[key].recovery is not None, **result.public()}
    if details and result.code != "binding_changed":
        report["bound_ip"] = _host(current.data)
        if result.path:
            report["candidate_ip"] = _host(result.candidate)
            report["network"] = result.path.details()
    return report


class Recovery:
    """一次人工授权周期内的地址状态。所有准备、提交与回退均由本路会话串行驱动。"""

    def __init__(self, pool: InventoryPool, config: Settings, key: str, access: dict[str, Access]) -> None:
        """固定读入时的绑定版本，提交后同步监督器的版本，防止重复回收同一工作进程。"""
        self.pool, self.config, self.key, self.access = pool, config, key, access
        self.original = access[key]
        self.latest = Review("checking", "")
        self.verified_utc: str | None = None
        self.updated_utc: str | None = None
        self.rollbacks = self.migrations = 0
        self.pending = False

    def status(self) -> dict[str, object]:
        """区分已观测、待首帧、已切换及回退，不将候选误报为当前有效来源。"""
        return {**self.latest.public(), "pending": self.pending, "verified_utc": self.verified_utc,
                "updated_utc": self.updated_utc, "migrations": self.migrations, "rollbacks": self.rollbacks}

    async def prepare(self) -> dict[str, object]:
        """冷启动或重试前重新核对原授权，绝不盲目回连过期或冲突的旧地址。"""
        if self.latest.code == "auth_required":
            raise InventoryError("auth_required")
        self.latest = await review(self.pool, self.config, self.key, self.original)
        if self.latest.code != "ready":
            raise InventoryError(self.latest.code)
        self.pending = True
        return self.latest.candidate

    async def confirm(self, received_ns: int) -> None:
        """工作进程已完成设备认证、关键帧和时钟预热。重新核验路径后原子提交同一代候选。"""
        policy = self.config.channels[self.key].recovery
        if not self.pending or not policy:
            raise InventoryError("binding_changed")
        candidate = self.latest.candidate
        path = await _check_path(candidate, policy)
        self.latest.path = path
        if path.code != "ready":
            raise InventoryError(path.code)
        if self.latest.changed and not policy.require_firewall and path.neighbor != "match":
            raise InventoryError("neighbor_unconfirmed")
        if not 0 <= time.monotonic_ns() - received_ns <= MAX_AGE_NS:
            raise InventoryError("stale_candidate")
        try:
            value = commit_address(self.config, self.key, self.original, candidate)
        except (OSError, ValueError, TypeError, RecursionError):
            raise InventoryError("commit_failed") from None
        self.original = self.access[self.key] = value
        self.verified_utc = _utc()
        if self.latest.changed:
            self.migrations += 1
            self.updated_utc = self.verified_utc
            LOG.info("channel=%s address=committed", self.key)
        self.latest.code = "verified"
        self.pending = False

    def reject(self, code: str) -> None:
        """首帧前失败即销毁在途候选。旧绑定未被覆盖，等待下次核实再决定连接目标。"""
        if self.pending:
            if self.latest.changed:
                self.rollbacks += 1
                LOG.info("channel=%s address=rolled_back reason=%s", self.key, code)
            self.latest.code = code
            self.latest.candidate.clear()
            self.pending = False

    async def monitor(self) -> None:
        """健康流只检查清单与网络变化。授权拒绝后不再查询，直到本地管理员更新授权。"""
        while True:
            await asyncio.sleep(RECHECK_SECONDS)
            self.latest = await review(self.pool, self.config, self.key, self.original)
            if self.latest.code == "auth_required":
                return
