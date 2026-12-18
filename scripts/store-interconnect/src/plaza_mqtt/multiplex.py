"""M6 在一个 MQTT 5 短连接上恢复多条关系。

精确订阅与临时聚合共用一份本机准入表。Paho 线程仅处理传输边界，按关系
限流、去重和排队。上层仍须解密、验签并核实代次和授权后才能处理 HELLO。
"""

from __future__ import annotations

import math
from collections import Counter, OrderedDict, deque
from dataclasses import dataclass, field
from hashlib import sha256
from threading import Condition, Lock
from time import monotonic
from typing import Self

from paho.mqtt.client import MQTTMessage

from .credentials import Account
from .signals import (
    _IDENTIFIER,
    _USER,
    PUBLISH_LIMIT,
    Signal,
    _admit,
    _connect,
    _decode,
    _publish,
    _subscribe,
)
from .transport import MESSAGE_TTL, Failure, Route, Session

_EXACT = 8
_RELATIONS = 50


@dataclass(repr=False)
class _Channel:
    """已核准的单条关系。每秒入站和排队上限各为一个对端的最大发布量。"""

    peer: str
    inspections: deque[float] = field(default_factory=deque)
    arrivals: deque[float] = field(default_factory=deque)
    pending: deque[tuple[float, Signal]] = field(default_factory=deque)
    # 仅已入队的消息占用摘要位置。按插入时间淘汰，最多保留 30 × 8 个。
    seen: OrderedDict[bytes, float] = field(default_factory=OrderedDict)


class Multiplex:
    """同一客户端串行变更订阅、发布消息，允许独立线程同时取件。"""

    def __init__(
        self, route: Route, account: Account, *, aggregate_allowed: bool = False
    ) -> None:
        """创建一次恢复连接，聚合能力默认关闭。

        :param route: 已确定的 TLS 或 WSS 路线。
        :param account: 当前节点独立的测试账号。
        :param aggregate_allowed: 调用方确认允许本轮使用临时聚合订阅。
        """
        self._owner = account.username
        self._aggregate = f"plaza/v1/+/{self._owner}/+"
        self._allowed = aggregate_allowed is True
        self._commands = Lock()
        self._changed = Condition()
        self._channels: dict[str, _Channel] = {}
        self._ready: deque[str] = deque()
        self._outgoing: deque[float] = deque()
        self._filters: set[str] = set()
        self._switching = False
        self._closed = False
        self._start: float | None = None
        self._end: float | None = None
        self._counts: Counter[str] = Counter(
            sent_bytes=0,
            received_bytes=0,
            sent_count=0,
            received_count=0,
            duplicates=0,
            rejected=0,
            peak_subscriptions=0,
            expands=0,
            narrows=0,
            peak_publish=0,
        )
        self._session = Session(route, account, on_signal=self._collect)

    def __enter__(self) -> Self:
        """收到新会话的 CONNACK 后开始计时，实例不可复用。"""
        with self._commands:
            if self._closed or self._start is not None:
                raise Failure("signal_session")
            try:
                _connect(self._session)
                self._start = monotonic()
                return self
            except BaseException as exc:
                self._close(type(exc))
                raise

    def __exit__(self, exc_type: object, *_: object) -> None:
        """主动清除准入表、结束取件等待并回收底层连接。"""
        with self._commands:
            self._close(exc_type)

    def _close(self, exc_type: object) -> None:
        """订阅变更失败时关闭零持久会话，避免残余聚合收件。

        :param exc_type: 传递给底层客户端的当前异常类型。
        """
        with self._changed:
            if self._closed:
                return
            self._closed = True
            self._filters.clear()
            self._replace({})
            self._changed.notify_all()
        try:
            self._session.__exit__(exc_type)
        finally:
            self._end = monotonic()

    @property
    def released(self) -> bool:
        """确认订阅、待取消息和网络连接均已释放。"""
        return self._closed and self._session.released

    def _check(self) -> None:
        """拒绝尚未确认、意外断线及已关闭的客户端。"""
        if self._closed or self._start is None or not self._session.active:
            raise Failure("signal_disconnected")

    def _accepts(self, tag: str, peer: str) -> bool:
        """收件和发布均按标签与对端联合检查，不凭通配订阅建立信任。

        :param tag: 已登记关系的标签。
        :param peer: 消息来源或目标账户。
        """
        return tag in self._channels and self._channels[tag].peer == peer

    def _replace(self, routes: dict[str, str]) -> None:
        """立即撤去非待办关系，保留仍在恢复的关系队列及其去重窗口。

        :param routes: 经本端验证的新关系集合。
        """
        for tag in self._channels.keys() - routes.keys():
            self._counts["rejected"] += len(self._channels.pop(tag).pending)
        self._ready = deque(tag for tag in self._ready if tag in routes)
        for tag in routes.keys() - self._channels.keys():
            self._channels[tag] = _Channel(routes[tag])

    def _targets(self, routes: dict[str, str]) -> set[str]:
        """约束订阅规模及每条路由的身份，禁止标签被同时转给另一对端。

        :param routes: 本次待恢复的全部关系。
        :return: 目标过滤器集合，聚合时固定只有一个。
        """
        if len(routes) > _RELATIONS or (len(routes) > _EXACT and not self._allowed):
            raise Failure("signal_subscription_limit")
        for tag, peer in routes.items():
            if (
                not _IDENTIFIER.fullmatch(tag)
                or not _USER.fullmatch(peer)
                or peer == self._owner
            ):
                raise Failure("signal_route")
            if tag in self._channels and not self._accepts(tag, peer):
                raise Failure("signal_conflict")
        if len(routes) > _EXACT:
            return {self._aggregate}
        return {f"plaza/v1/{peer}/{self._owner}/{tag}" for tag, peer in routes.items()}

    def _retire(self, topic: str) -> None:
        """仅在收到成功的 UNSUBACK 后释放本机订阅名额。

        :param topic: 不再需要的旧过滤器。
        """
        ack = self._session.unsubscribe(topic)
        if ack.kind != "unsubscribe" or ack.code != 0:
            raise Failure("signal_unsubscribe")
        self._filters.remove(topic)

    def _switch(self, targets: set[str]) -> None:
        """先拿到新过滤器的 SUBACK，再撤旧订阅，最多临时使用第九个位置。

        :param targets: 已完成本机权限检查的过滤器集合。
        """
        old = sorted(self._filters - targets)
        for topic in sorted(targets - self._filters):
            # 两批不同的精确订阅整批替换时，逐个腾出已退出关系的旧位置。
            # 由聚合收窄时恰好能容纳全部八个新订阅，最后才退订聚合。
            if len(self._filters) > _EXACT:
                self._retire(old.pop())
            _subscribe(self._session, topic)
            self._filters.add(topic)
            self._counts["peak_subscriptions"] = max(
                self._counts["peak_subscriptions"], len(self._filters)
            )
            if topic == self._aggregate:
                self._counts["expands"] += 1
        for topic in old:
            self._retire(topic)
            if topic == self._aggregate:
                self._counts["narrows"] += 1

    def configure(self, routes: dict[str, str]) -> None:
        """原子切换可交付关系。网络线程可提前排队首包，确认完成前禁止交付。

        :param routes: 本轮关系标签到对端用户名的完整映射，空映射表示全部退订。
        """
        with self._commands:
            self._check()
            try:
                routes = routes.copy()
                targets = self._targets(routes)
                with self._changed:
                    self._switching = True
                    self._replace(routes)
                # 不持有回调线程使用的条件锁等待回执。
                self._switch(targets)
                with self._changed:
                    self._check()
                    self._switching = False
                    self._changed.notify_all()
            except BaseException as exc:
                self._close(type(exc))
                raise

    def send(self, packet: Signal) -> None:
        """核实反向订阅和本节点发布预算，发送单个有时效的密文。

        :param packet: 上层已签名并加密给对端的信令。
        """
        with self._commands:
            self._check()
            if (
                packet.sender != self._owner
                or not self._accepts(packet.tag, packet.recipient)
                or not packet.valid(sdp=True)
            ):
                raise Failure("signal_route")
            with self._changed:
                if not _admit(self._outgoing, monotonic(), PUBLISH_LIMIT):
                    raise Failure("signal_send_rate")
                self._counts["sent_count"] += 1
                self._counts["sent_bytes"] += len(packet.ciphertext)
                self._counts["peak_publish"] = max(
                    self._counts["peak_publish"], len(self._outgoing)
                )
            _publish(self._session, packet)

    def _inspect(self, tag: str, peer: str) -> bool:
        """按关系限制密文匹配与摘要计算开销，允许两个过滤器重叠投递。

        :param tag: 投递标签。
        :param peer: 主题中的来源账户。
        """
        return self._accepts(tag, peer) and _admit(
            self._channels[tag].inspections, monotonic(), 2 * PUBLISH_LIMIT
        )

    def _collect(self, message: MQTTMessage) -> None:
        """先计全部下行再筛选，去重仅占用获准来源自己的空间。

        :param message: Paho 交付的 MQTT 5 消息。
        """
        now = monotonic()
        with self._changed:
            self._counts["received_count"] += 1
            self._counts["received_bytes"] += len(message.payload)
            decoded = _decode(message, self._owner, self._inspect, sdp=True)
            if decoded is None:
                self._counts["rejected"] += 1
                return
            expiry, packet = decoded
            channel = self._channels[packet.tag]
            seen = channel.seen
            while seen and next(iter(seen.values())) <= now:
                seen.popitem(last=False)
            digest = sha256(
                bytes.fromhex(packet.request_id) + packet.ciphertext
            ).digest()
            if digest in seen:
                self._counts["duplicates"] += 1
                return
            if len(channel.pending) >= PUBLISH_LIMIT:
                # 各包的剩余时效可能不同，慢消费者不能让过期包占满下一轮的位置。
                channel.pending = deque(
                    item for item in channel.pending if item[0] > now
                )
                self._counts["rejected"] += PUBLISH_LIMIT - len(channel.pending)
                if not channel.pending:
                    self._ready.remove(packet.tag)
            if len(channel.pending) >= PUBLISH_LIMIT or not _admit(
                channel.arrivals, now, PUBLISH_LIMIT
            ):
                self._counts["rejected"] += 1
                return
            seen[digest] = now + MESSAGE_TTL
            if not channel.pending:
                self._ready.append(packet.tag)
            channel.pending.append((now + expiry, packet))
            self._changed.notify()

    def receive(self, timeout: float = 8.0) -> Signal:
        """在固定时间内按就绪关系轮转取件，不让单个来源占满全部排队位置。

        :param timeout: 最长等待秒数，零表示只取已经就绪的消息。
        :return: 仍在有效期内的待验签密文。
        """
        if not math.isfinite(timeout) or timeout < 0:
            raise ValueError("等待秒数无效")
        deadline = monotonic() + timeout
        with self._changed:
            while True:
                self._check()
                while not self._switching and self._ready:
                    tag = self._ready.popleft()
                    queue = self._channels[tag].pending
                    expiry, packet = queue.popleft()
                    if queue:
                        self._ready.append(tag)
                    if monotonic() < expiry:
                        return packet
                    self._counts["rejected"] += 1
                remaining = deadline - monotonic()
                if remaining <= 0:
                    raise Failure("timeout_signal")
                self._changed.wait(min(0.2, remaining))

    def stats(self) -> dict[str, int]:
        """取单连接累计计数。载荷含全部入站和提交发布，协议字节另含头部和控制报文。

        :return: 从 CONNACK 起算的毫秒及向上取整的分钟估算，断开后固定。
        """
        with self._changed:
            elapsed = 0
            if self._start is not None:
                end = self._end if self._end is not None else monotonic()
                elapsed = max(1, math.ceil((end - self._start) * 1000))
            return {
                **self._counts,
                "mqtt_sent_bytes": self._session.mqtt_sent_bytes,
                "mqtt_received_bytes": self._session.mqtt_received_bytes,
                "connected_ms": elapsed,
                "minutes": (elapsed + 59999) // 60000,
            }
