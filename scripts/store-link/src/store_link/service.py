"""受信工作台命令入口。单机一个经营主体、一对节点，手动停用优先于任何后台恢复。"""

from __future__ import annotations

import asyncio
import logging
import re
from typing import Any
from uuid import UUID

from plaza_mqtt import Account, Failure, Relation

from .config import Message, Refused, Settings, Trust, notice, now
from .control import Channel
from .exchange import Exchange, recover
from .ledger import Ledger, Sharing
from .traffic import Traffic

LOG = logging.getLogger(__name__)
_FIELDS = {
    "status": (),
    "readiness": ("shopId",),
    "list": (),
    "enable": ("version", "digest", "revision"),
    "disable": (),
    "invite": ("source", "shopId"),
    "join": ("link",),
    "approve": ("id", "code"),
    "cancel": ("id",),
    **{
        op: ("id", "epoch")
        for op in ("summary", "resume", "renew", "remove", "pause", "retry")
    },
}
_READ = {"status", "readiness", "list", "summary"}


class Service:
    """所有状态变更都在一个事件循环内，只有已启用的服务持有网络任务。"""

    def __init__(self, cfg: Settings) -> None:
        """只打开本机账本，禁用状态不加载 MQTT 账号或执行网络探测。

        :param cfg: 本地运维部署配置。
        """
        cfg.secure()
        self.cfg = cfg
        self.ledger = Ledger(cfg.root, cfg.owner)
        self.traffic = Traffic(cfg)
        self.trust: Trust | None = None
        self.channel: Channel | None = None
        self.exchange: Exchange | None = None
        self.runner: asyncio.Task[None] | None = None
        self.pair_job: asyncio.Task[None] | None = None
        self.changing = asyncio.Lock()
        self.problem: str | None = None

    def _load(self) -> Trust:
        """先离线校验本端配置与签发证明，缺少凭据时拒绝启用。"""
        try:
            trust = Trust(self.cfg, self.cfg.pairing())
            if (
                Account.read(self.cfg.device / "account.json").username
                != trust.pairing.peer.username
            ):
                raise Refused("denied")
            self.cfg.route.context()
            self.ledger.pin(trust.serial, trust.remote)
            return trust
        except (OSError, ValueError, KeyError, TypeError):
            raise Refused("unconfigured") from None

    def _current(self) -> Trust:
        """每个业务入口都验证本地开关、最新清单与当前身份。"""
        if not self.ledger.recheck_notice():
            raise Refused("disabled")
        if not self.trust:
            raise Refused("unavailable")
        self.ledger.pin(self.trust.refresh(), self.trust.remote)
        return self.trust

    def _status(self) -> Message:
        """停用后状态页仍可访问，不显示真实凭据。"""
        row = self.ledger.status()
        problem = self.problem
        if row.enabled and self.trust and not problem:
            left = self.trust.deadline - now()
            if left <= 0:
                problem = "certificate"
            elif left <= 6 * 3600000:
                problem = "renewal_due"
        return {
            "enabled": row.enabled,
            "revision": row.revision,
            "acceptedVersion": row.accepted,
            "acceptedAt": row.accepted_at,
            "node": self.trust.pairing.peer.node[:12].upper() if self.trust else None,
            "problem": problem,
        }

    @staticmethod
    def _verified(trust: Trust, row: Sharing) -> Relation | None:
        """失效的对端证明禁止重连与续批，保留本机移除入口。

        :param trust: 刚通过本机身份与签名清单核验的授权。
        :param row: 当前目录中的唯一已提交关系。
        """
        try:
            pair = trust.pairing.confirmed(row.id)
            trust.check(trust.pairing.remote(pair))
        except (Refused, ValueError):
            return None
        if row.peer != trust.remote or row.resource != pair.grant.resource:
            return None
        return pair

    def _connect(self) -> None:
        """重启只恢复已激活配对。暂停关系只允许复核授权。"""
        if self.runner and not self.runner.done():
            return
        rows = self.ledger.rows()
        if not rows:
            return
        trust = self._current()
        pair = self._verified(trust, rows[0])
        if pair is None:
            return
        self.channel = Channel(trust, self.ledger, self.traffic, pair)
        self.runner = asyncio.create_task(self.channel.run())

    async def _stop(self) -> None:
        """先使所有在途结果失效，再等待本地信令和控制任务退出。"""
        if self.channel:
            self.channel.active = False
            self.channel.invalidate()
        self.channel = None
        self.trust = None
        if self.exchange and not self.exchange.ready.done():
            # 若协商任务还未获得第一次调度，取消协程不会执行它自己的 finally。
            self.exchange.ready.set_exception(Refused("disabled"))
        self.exchange = None
        jobs = [t for t in (self.runner, self.pair_job) if t]
        for task in jobs:
            task.cancel()
        draining = asyncio.gather(*jobs, return_exceptions=True)
        try:
            await asyncio.shield(draining)
        except asyncio.CancelledError:
            # 服务退出可能恰好取消正在停用的管理请求，仍要等网络任务回收。
            await draining
            raise
        finally:
            self.runner = self.pair_job = None

    async def _enabled(self) -> bool:
        """在启停锁内复核告知。重新启用前必须收完上次失效的连接与邀请。"""
        if self.ledger.recheck_notice():
            return True
        if self.trust or self.runner or self.pair_job:
            await self._stop()
        self.problem = None
        return False

    async def close(self) -> None:
        """正常退出保留启用意图，下一次启动仍需通过全部校验。"""
        async with self.changing:
            await self._stop()

    async def tick(self) -> None:
        """本机定时任务检查告知更新、撤销、身份刷新和中断事务。"""
        async with self.changing:
            try:
                if not await self._enabled():
                    return
                if not self.trust:
                    self.trust = self._load()
                trust = self._current()
                if self.channel:
                    self.channel.current()
                if self.exchange and now() >= self.exchange.deadline:
                    await self._cancel()
                if (not self.pair_job or self.pair_job.done()) and self.ledger.rows(
                    "preparing"
                ):
                    self.pair_job = asyncio.create_task(self._recover(trust))
                self._connect()
                self.problem = None
            except (OSError, Refused, ValueError, KeyError):
                self.problem = "unavailable"
                if self.trust:
                    await self._stop()

    async def _recover(self, trust: Trust) -> None:
        """重启后检查最后一次受理结果，重试有界且不跨停用。

        :param trust: 当前实例的有效身份。
        """
        for row in self.ledger.rows("preparing"):
            try:
                await recover(trust, self.ledger, row)
            except (ValueError, OSError, Refused, Failure):
                LOG.warning("暂时无法核对最终配对回执")
                await asyncio.sleep(30)

    async def _directory(self) -> Message:
        """同名店按独立资源区分，目录请求从不拉取摘要或开启视频。"""
        revision = self.ledger.status().revision
        sources = {}
        rows = self.ledger.rows()
        # 存在申请或配对时不能再发邀请。工作台目录刷新不应为此逐次查询客流和账号库。
        if (
            self.cfg.traffic
            and not self.exchange
            and not rows
            and not self.ledger.rows("preparing")
        ):
            try:
                sources = await self.traffic.sources()
            except Refused:
                pass
            rows = self.ledger.rows()
        trust = self._current()
        if revision != self.ledger.status().revision:
            raise Refused("stale")
        blocked = bool(rows and self._verified(trust, rows[0]) is None)
        channel = None if blocked else self.channel
        pending = self.exchange.view() if self.exchange else None
        if not pending:
            for preparing in self.ledger.rows("preparing"):
                pending = {
                    "id": preparing.id,
                    "direction": preparing.direction,
                    "stage": "approved",
                    "peer": preparing.alias,
                    "label": preparing.label,
                    "code": None,
                    "expiresAt": preparing.since + 300000,
                    "until": preparing.until,
                    "problem": None,
                }
        return {
            "node": trust.pairing.peer.node[:12].upper(),
            "sources": [{"id": k, **v} for k, v in sources.items()],
            "pending": pending,
            "relations": [
                {
                    "id": r.id,
                    "direction": r.direction,
                    "peer": r.alias,
                    "label": r.label
                    if r.direction == "out"
                    or (r.status() == "active" and channel and channel.connected)
                    else "接收的共享",
                    "state": "suspended" if blocked else r.status(),
                    "connected": bool(channel and channel.connected),
                    "epoch": r.epoch,
                    "until": r.until,
                    "problem": "peer_invalid"
                    if blocked
                    else "source_invalid"
                    if r.state == "suspended" and not r.held
                    else (channel.net.problem or channel.problem)
                    if channel
                    else "offline",
                }
                for r in rows
            ],
        }

    async def _pair(self, flow: Exchange, link: str) -> None:
        """处理短时申请。回执中断交由同一配对的签名状态查询恢复。

        :param flow: 当前唯一核对窗口。
        :param link: 已经限制长度的带外邀请。
        """
        try:
            await flow.run(link)
        except (Refused, ValueError, Failure, OSError, TypeError, KeyError) as exc:
            if isinstance(exc, Refused):
                flow.problem = str(exc)
            elif isinstance(exc, ValueError):
                flow.problem = "invalid_invite"
            else:
                flow.problem = "timeout" if isinstance(exc, TimeoutError) else "offline"
            LOG.info("配对未完成 %s", flow.problem)
        finally:
            if not flow.ready.done():
                flow.ready.set_exception(Refused(flow.problem or "disabled"))
            if self.exchange is flow and (
                flow.row or flow.problem is None or flow.problem == "invalid_invite"
            ):
                self.exchange = None

    async def _begin(self, msg: dict[str, Any]) -> asyncio.Future[Message]:
        """仅在本地来源核对通过后创建申请。

        :param msg: 已通过身份和结构检查的操作。
        """
        if (
            self.exchange
            or self.ledger.rows()
            or self.ledger.rows("preparing")
            or (self.pair_job and not self.pair_job.done())
        ):
            raise Refused("conflict")
        source = msg.get("source", "")
        label = "共享入口"
        if source:
            sources = await self.traffic.sources()
            if source not in sources or sources[source]["shopId"] != msg["shopId"]:
                raise Refused("source_invalid")
            label = sources[source]["label"]
        self.exchange = Exchange(self._current(), self.ledger, source, label)
        self.pair_job = asyncio.create_task(
            self._pair(self.exchange, msg.get("link", ""))
        )
        return self.exchange.ready

    async def _cancel(self) -> None:
        """取消等待中的审批，不能用旧回执恢复用户取消的授权。"""
        flow, self.exchange = self.exchange, None
        if flow and not flow.ready.done():
            flow.ready.set_exception(Refused("stale"))
        if self.pair_job:
            self.pair_job.cancel()
            await asyncio.gather(self.pair_job, return_exceptions=True)
            self.pair_job = None
        for row in self.ledger.rows("preparing"):
            self.ledger.finish(row.id, active=False)
            if self.trust:
                self._revoke(row, self.trust, flow)

    @staticmethod
    def _revoke(row: Sharing, trust: Trust, flow: Exchange | None = None) -> None:
        """业务撤销已落盘后，清理同一条可恢复的加密凭据。

        :param row: 已标记移除的关系。
        :param trust: 操作时的本地证明。
        :param flow: 未重启时可直接核对的审批记录。
        """
        try:
            if flow and flow.row and flow.row.reference == row.id:
                tag = flow.row.tag
            else:
                try:
                    tag = trust.pairing.confirmed(row.id).tag
                except ValueError:
                    tag, _ = trust.pairing.resume_route(row.id, source=False)
            trust.pairing.revoke(tag)
        except (OSError, ValueError):
            # 未完成密钥提交或已吊销时没有可继续使用的凭据。
            LOG.info("本机配对凭据未找到或已失效")

    async def _manage(self, msg: dict[str, Any], key: str) -> Message:
        """已验证管理员在本机变更唯一的有向授权。

        :param msg: 已校验的审批、撤权、续期或重试命令。
        :param key: 与授权变更一同提交的审计记录摘要。
        """
        op = msg["op"]
        ref = msg["id"]
        if op in {"approve", "cancel"}:
            flow = self.exchange
            if (
                not flow
                and op == "cancel"
                and any(r.id == ref for r in self.ledger.rows("preparing"))
            ):
                await self._cancel()
                if any(r.id == ref for r in self.ledger.rows()):
                    raise Refused("stale")
                return {"ok": True}
            if not flow or flow.id != ref:
                raise Refused("stale")
            if op == "cancel":
                await self._cancel()
            else:
                if flow.source and flow.source not in await self.traffic.sources():
                    raise Refused("source_invalid")
                self._current()
                flow.approve(msg["code"])
            return {"ok": True}
        row = self.ledger.read(ref)
        if row.epoch != msg["epoch"]:
            raise Refused("stale")
        channel = self.channel
        if op != "remove" and self._verified(self._current(), row) is None:
            raise Refused("peer_invalid")
        if op == "retry":
            if channel:
                channel.manual.set()
                channel.net.retry(channel.rel.tag)
            return {"ok": True}
        if op in {"resume", "renew"} and row.direction == "out":
            if row.source not in await self.traffic.sources():
                raise Refused("source_invalid")
            if self._verified(self._current(), row) is None:
                raise Refused("peer_invalid")
        self.ledger.change(ref, row.epoch, op, key)
        if op == "remove":
            if channel:
                channel.active = False
                channel.invalidate()
                if self.runner:
                    self.runner.cancel()
                    await asyncio.gather(self.runner, return_exceptions=True)
                self.channel = None
            if self.trust:
                self._revoke(row, self.trust)
        elif channel:
            if channel.out:
                await channel.notify(row.epoch + 1)
            else:
                channel.invalidate()
        return {"ok": True}

    def _check(self, msg: dict[str, Any]) -> str:
        """Unix 身份之外，逐项限制操作和请求字段。

        :param msg: 本机工作台传入的单个请求。
        """
        op = msg.get("op")
        if (
            not isinstance(op, str)
            or op not in _FIELDS
            or msg.get("owner") != self.cfg.owner
        ):
            raise Refused("forbidden")
        keys = {"op", "owner", "actor", *_FIELDS[op]}
        if op not in _READ:
            keys.add("key")
        if msg.keys() != keys:
            raise Refused("invalid")
        for name in keys:
            value = msg[name]
            if name in {"epoch", "revision"}:
                if type(value) is not int or not 0 <= value < 2**53:
                    raise Refused("invalid")
            elif (
                not isinstance(value, str)
                or not 0 < len(value) <= (3000 if name == "link" else 256)
                or not value.isprintable()
            ):
                raise Refused("invalid")
        if "id" in keys and not re.fullmatch("[a-f0-9]{16}", msg["id"]):
            raise Refused("invalid")
        if "key" in keys and str(UUID(msg["key"])) != msg["key"]:
            raise Refused("invalid")
        return op

    async def call(self, msg: dict[str, Any]) -> Message:
        """状态查看和紧急停用不要求云端健康。其余调用在服务端再查开关。

        :param msg: 已通过套接字来源校验的消息。
        """
        op = self._check(msg)
        if op == "status":
            async with self.changing:
                await self._enabled()
                return self._status()
        if op == "readiness":
            # 预检与目录受同一启停许可约束，等待本机客流进程期间也可能停用。
            self._current()
            revision = self.ledger.status().revision
            sources = await self.traffic.sources()
            self._current()
            if revision != self.ledger.status().revision:
                raise Refused("stale")
            return {
                "available": any(
                    row["shopId"] == msg["shopId"] for row in sources.values()
                )
            }
        if op in {"list", "summary"}:
            self._current()
            if op == "list":
                return await self._directory()
            if not self.channel or self.channel.ref != msg["id"]:
                raise Refused("denied")
            return await self.channel.summary(msg["epoch"])
        revision = self.ledger.status().revision
        with self.ledger.record(msg["actor"], msg) as key:
            async with self.changing:
                if op not in ("enable", "disable"):
                    self._current()
                    if revision != self.ledger.status().revision:
                        raise Refused("stale")
                if op == "disable":
                    pending, trust, flow = (
                        self.ledger.rows("preparing"),
                        self.trust,
                        self.exchange,
                    )
                    self.ledger.switch(
                        False, msg["actor"], self.ledger.status().revision, key
                    )
                    await self._stop()
                    if trust:
                        for row in pending:
                            self._revoke(row, trust, flow)
                    self.problem = None
                    LOG.info("门店互联已停用")
                    return self._status()
                if op == "enable":
                    confirmed = (msg["version"], msg["digest"])
                    if (
                        await self._enabled()
                        or self.ledger.status().revision != msg["revision"]
                        or confirmed != notice()
                    ):
                        raise Refused("stale")
                    trust = self._load()
                    self.ledger.switch(
                        True, msg["actor"], msg["revision"], key, confirmed=confirmed
                    )
                    self.trust = trust
                    self.problem = None
                    LOG.info("管理员已确认启用门店互联")
                    return self._status()
                if op not in {"invite", "join"}:
                    return await self._manage(msg, key)
                ready = await self._begin(msg)
            result = await asyncio.shield(ready)
            self._current()
            if revision != self.ledger.status().revision:
                raise Refused("stale")
            return result
