"""双向控制通道。节点信任仅用于同步授权，真实数据在 A 端逐次授权后交付。"""

from __future__ import annotations

import asyncio
import logging
import secrets
import time
from typing import Any

from plaza_mqtt import Relation
from plaza_rtc import DirectError

from .config import Message, Refused, Trust, now
from .ledger import Ledger, Sharing
from .network import Link, Network
from .traffic import Traffic, validate

LOG = logging.getLogger(__name__)


class Channel:
    """一对节点的连接生命周期和业务请求关联。单连接同一时间只读一个资源。"""

    def __init__(
        self, trust: Trust, db: Ledger, traffic: Traffic, relation: Relation
    ) -> None:
        """配对与读权限分离，暂停时仍能核对更高代授权。

        :param trust: 双方签发信任。
        :param db: 本地事务仓储。
        :param traffic: 本地受限客流入口。
        :param relation: 已由双方确认的不可变配对。
        """
        self.trust = trust
        cfg = trust.cfg
        self.db = db
        self.traffic = traffic
        self.rel = relation
        self.ref = relation.reference
        self.out = relation.owner == trust.pairing.peer.node
        self.net = Network(
            cfg.device,
            cfg.pin,
            cfg.status,
            cfg.route.host,
            cfg.route.ca,
            cfg.stun,
            state=cfg.pairs,
            wss=cfg.route.wss,
        )
        if self.out:
            self.net.answer_status = trust.pairing.answer_status
        self.link: Link | None = None
        self.problem: str | None = None
        self.verified = False
        self.minimum = 0
        self.pending: asyncio.Future[Message] | None = None
        self.request_id = ""
        self.serial = asyncio.Lock()
        self.changed = asyncio.Event()
        self._flight: asyncio.Task[Message] | None = None
        self.last_window = (-1, -1, -1)
        self.manual = asyncio.Event()
        self.active = True
        self._last_requests: list[float] = []

    def current(self) -> Sharing:
        """发送与接收均在最后一次异步等待后重新核对本机与对端授权。"""
        if not self.active or not self.db.recheck_notice():
            raise Refused("disabled")
        self.db.pin(self.trust.refresh(), self.trust.remote)
        pair = self.trust.pairing.active(self.rel.tag)
        self.trust.check(self.trust.pairing.remote(pair))
        row = self.db.read(self.ref)
        if (
            pair != self.rel
            or row.peer != self.trust.remote
            or row.resource != pair.grant.resource
        ):
            raise Refused("denied")
        return row

    @property
    def connected(self) -> bool:
        """接收方重连后目录尚未复核时不得显示旧摘要。"""
        return self.active and self.link is not None and (self.out or self.verified)

    def invalidate(self) -> None:
        """使旧结果立即失效，同时唤醒目录同步任务。"""
        self.verified = False
        self.changed.set()
        if self.pending and not self.pending.done():
            self.pending.set_exception(Refused("stale"))

    async def notify(self, epoch: int) -> None:
        """只作废旧代次，接收方必须另行拉取权威状态。

        :param epoch: 本次已提交的变更版本。
        """
        if self.out and self.link:
            try:
                await self.link.send({"op": "grant.changed", "epoch": epoch})
            except DirectError:
                self.invalidate()

    async def _serve(self, link: Link) -> None:
        """A 侧只接受已核准操作，限制在途量和无效请求，禁止将旧版本排队发出。

        :param link: 本代绑定连接。
        """
        while True:
            msg = await link.receive()
            tick = time.monotonic()
            self._last_requests = [t for t in self._last_requests if t > tick - 1]
            self._last_requests.append(tick)
            if len(self._last_requests) > 8 or set(msg) != {
                "op",
                "request",
                "epoch",
                "resource",
                "until",
            }:
                raise Refused("denied")
            op = msg["op"]
            if (
                op not in ("resources.list", "traffic.summary.read")
                or msg["resource"] != self.rel.grant.resource
                or type(msg["epoch"]) is not int
                or not 1 <= msg["epoch"] < 2**53
                or type(msg["until"]) is not int
                or not now() < msg["until"] <= now() + 6000
                or not isinstance(msg["request"], str)
                or len(msg["request"]) != 32
            ):
                raise Refused("invalid")
            row = self.current()
            reply: Message = {"request": msg["request"], "op": op}
            if op == "resources.list":
                unavailable = False
                if row.status() == "active":
                    try:
                        sources = await self.traffic.sources()
                        if row.source not in sources:
                            raise Refused("source_invalid")
                    except Refused as exc:
                        if (
                            str(exc) == "source_invalid"
                            and self.current().epoch == row.epoch
                        ):
                            self.db.change(row.id, row.epoch, "invalidate")
                        elif str(exc) != "source_invalid":
                            # 本机 IPC 暂不可用时保留健康的控制通道，禁止反复唤醒 MQTT。
                            unavailable = True
                row = self.current()
                state = row.status()
                if unavailable and state == "active":
                    reply.update(error="unavailable")
                else:
                    reply.update(
                        epoch=row.epoch,
                        state=state,
                        until=row.until,
                        label=row.label if state == "active" else "",
                    )
            else:
                try:
                    if msg["epoch"] != row.epoch or row.status() != "active":
                        raise Refused("stale")
                    summary = await self.traffic.read(row.source, row.since)
                    after = self.current()
                    if after.epoch != row.epoch or after.status() != "active":
                        raise Refused("stale")
                    deadline = min(
                        now() + 15000,
                        after.until,
                        self.trust.deadline,
                        int(str(summary["end"])) + 300000,
                    )
                    reply.update(epoch=row.epoch, summary=summary, leaseUntil=deadline)
                    if summary["state"] == "waiting":
                        reply["firstWindowEnd"] = (
                            (row.since + 299999) // 300000 + 1
                        ) * 300000
                except Refused as exc:
                    if (
                        str(exc) == "source_invalid"
                        and self.current().epoch == row.epoch
                    ):
                        self.db.change(row.id, row.epoch, "invalidate")
                        await self.notify(row.epoch + 1)
                    reply.update(error=str(exc))
            if now() < msg["until"]:
                await link.send(reply)
                if op == "resources.list" and "error" not in reply and row.notify:
                    self.db.acknowledged(row.id, row.epoch)

    async def _receive(self, link: Link) -> None:
        """B 的单一收件者，通知优先于未完成的查询。

        :param link: 当前已核验连接。
        """
        while True:
            msg = await link.receive()
            if msg.get("op") == "grant.changed":
                if (
                    set(msg) != {"op", "epoch"}
                    or type(msg["epoch"]) is not int
                    or not 1 <= msg["epoch"] < 2**53
                ):
                    raise Refused("invalid")
                if msg["epoch"] > self.current().epoch:
                    self.minimum = max(self.minimum, msg["epoch"])
                    self.invalidate()
            elif (
                self.pending
                and not self.pending.done()
                and msg.get("request") == self.request_id
            ):
                self.pending.set_result(msg)

    async def _request(self, op: str, epoch: int) -> dict[str, Any]:
        """同一会话只保留一个请求，跨代回包直接拒绝。

        :param op: 固定的只读业务动作。
        :param epoch: 本地最后一次核对的授权代次。
        """
        async with asyncio.timeout(3), self.serial:
            link = self.link
            if not link or self.current().held:
                raise Refused("offline")
            self.request_id = secrets.token_hex(16)
            self.pending = asyncio.get_running_loop().create_future()
            deadline = now() + 3000
            try:
                await link.send(
                    {
                        "op": op,
                        "request": self.request_id,
                        "resource": self.rel.grant.resource,
                        "epoch": epoch,
                        "until": deadline,
                    }
                )
                msg = await self.pending
                if (
                    self.link is not link
                    or msg.get("op") != op
                    or now() >= deadline
                    or self.current().held
                ):
                    raise Refused("stale")
                if "error" in msg:
                    if set(msg) != {"op", "request", "error"} or msg["error"] not in (
                        "stale",
                        "source_invalid",
                        "unavailable",
                        "denied",
                        "invalid",
                    ):
                        raise Refused("invalid")
                    raise Refused(msg["error"])
                received = msg.get("epoch")
                if (
                    type(received) is not int
                    or not 1 <= received < 2**53
                    or received < self.minimum
                ):
                    raise Refused("stale")
                return msg
            finally:
                self.pending = None

    async def _sync(self) -> None:
        """连接初建、重连或接到失效通知后重新拉取，丢通知最多等待五秒。"""
        while True:
            self.changed.clear()
            row = self.current()
            if not row.held:
                try:
                    msg = await self._request("resources.list", row.epoch)
                except Refused as exc:
                    if str(exc) == "stale" and self.changed.is_set():
                        continue
                    if str(exc) != "unavailable":
                        raise
                    self.verified = False
                    self.problem = "unavailable"
                else:
                    if (
                        set(msg)
                        != {"op", "request", "state", "epoch", "label", "until"}
                        or msg["state"]
                        not in ("paused", "active", "expired", "suspended")
                        or type(msg["until"]) is not int
                        or not 0 < msg["until"] <= now() + 7 * 86400000 + 3000
                        or not isinstance(msg["label"], str)
                        or len(msg["label"]) > 256
                    ):
                        raise Refused("invalid")
                    self.db.sync(
                        self.ref,
                        msg["epoch"],
                        msg["state"],
                        msg["until"],
                        msg["label"] or "已暂停共享",
                    )
                    self.problem = None
                    self.verified = True
            try:
                await asyncio.wait_for(self.changed.wait(), 5)
            except TimeoutError:
                pass

    async def _fetch(self, epoch: int) -> Message:
        """取当前窗口，拒绝低修订和过期许可，禁止重复累计。

        :param epoch: 本次读取的来源授权版本。
        """
        msg = await self._request("traffic.summary.read", epoch)
        if (
            set(msg) - {"firstWindowEnd"}
            != {"request", "op", "epoch", "summary", "leaseUntil"}
            or type(msg["leaseUntil"]) is not int
            or msg["epoch"] != epoch
            or not self.connected
            or self.current().epoch != epoch
        ):
            raise Refused("stale")
        summary = validate(msg["summary"])
        window = (epoch, int(str(summary["start"])), int(str(summary["revision"])))
        if window < self.last_window:
            raise Refused("stale")
        self.last_window = window
        lease = min(
            msg["leaseUntil"],
            self.current().until,
            self.trust.deadline,
            now() + 15000,
            window[1] + 600000,
        )
        if lease <= now():
            raise Refused("expired")
        result: Message = {"summary": summary, "leaseUntil": lease}
        if summary["state"] == "waiting":
            first = msg.get("firstWindowEnd")
            if (
                type(first) is not int
                or first % 300000
                or not window[1] + 300000 < first <= window[1] + 900000
            ):
                raise Refused("invalid")
            result["firstWindowEnd"] = first
        return result

    async def summary(self, epoch: int) -> Message:
        """合并多标签页在途的同一查询，不保留历史统计。

        :param epoch: 浏览器刚核对的来源授权代次。
        """
        row = self.current()
        if (
            self.out
            or not self.connected
            or epoch != row.epoch
            or row.status() != "active"
        ):
            raise Refused("denied")
        if not self._flight or self._flight.done():
            self._flight = asyncio.create_task(self._fetch(epoch))
        result = await asyncio.wait_for(asyncio.shield(self._flight), 3)
        after = self.current()
        if not self.connected or after.epoch != epoch or after.status() != "active":
            raise Refused("stale")
        return result

    async def _release(self, old: Link | None, tasks: list[asyncio.Task[None]]) -> None:
        """独立回收本代任务。停用恰逢连接已开始清理时也要等待实际释放。

        :param old: 先从业务路径隔离的旧连接。
        :param tasks: 这一代监听和复核任务。
        """
        for task in tasks:
            task.cancel()
        if self._flight:
            self._flight.cancel()
            await asyncio.gather(self._flight, return_exceptions=True)
            self._flight = None
        await asyncio.gather(*tasks, return_exceptions=True)
        if old:
            await old.close()

    async def run(self) -> None:
        """单关系后台恢复。关闭时取消监听、查询、心跳及所有信令。"""
        while self.active:
            tasks: list[asyncio.Task[None]] = []
            try:
                self.current()
                self.link = await self.net.reconnect(self.rel)
                self.current()
                self.problem = None
                if self.out:
                    await self._serve(self.link)
                else:
                    tasks = [
                        asyncio.create_task(self._receive(self.link)),
                        asyncio.create_task(self._sync()),
                    ]
                    done, _ = await asyncio.wait(
                        tasks, return_when=asyncio.FIRST_COMPLETED
                    )
                    for job in done:
                        job.result()
            except (Refused, TimeoutError, DirectError, OSError, ValueError) as exc:
                self.problem = (
                    exc.stage if isinstance(exc, DirectError) else "unavailable"
                )
                LOG.info("控制通道中断 %s", type(exc).__name__)
            finally:
                self.invalidate()
                old, self.link = self.link, None
                cleanup = asyncio.create_task(self._release(old, tasks))
                try:
                    await asyncio.shield(cleanup)
                except asyncio.CancelledError:
                    await cleanup
                    raise
            if self.problem in {"authorization", "certificate", "protocol"}:
                self.manual.clear()
                await self.manual.wait()
            else:
                await asyncio.sleep(2)
