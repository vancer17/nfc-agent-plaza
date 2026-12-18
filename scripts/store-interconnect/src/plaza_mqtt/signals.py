"""M2 至 M6 的 MQTT 5 短会话。校验投递元数据并限制入站开销，签名、时效和配对状态由上层核实。"""

from __future__ import annotations

import math
import re
from collections import deque
from collections.abc import Callable
from dataclasses import dataclass
from queue import Empty, Full, Queue
from time import monotonic
from typing import Self

from paho.mqtt.client import MQTTMessage

from .credentials import Account
from .identity import MAX_SDP_BYTES, MAX_SIGNAL_BYTES
from .transport import MESSAGE_TTL, Failure, Receipt, Route, Session

_IDENTIFIER = re.compile("[0-9a-f]{32}")
_USER = re.compile("[a-z0-9]{20,26}")
PUBLISH_LIMIT = 8
# 仅检查 compact JWE 的外形，完整算法和密码学验证由身份层执行。
_COMPACT = re.compile(
    rb"[A-Za-z0-9_-]+\.\.[A-Za-z0-9_-]{16}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{22}"
)


@dataclass(frozen=True, repr=False)
class Signal:
    """本轮投递的主题、关联编号和密文。接收方需核实签名中绑定的相同字段。"""

    sender: str
    recipient: str
    tag: str
    request_id: str
    ciphertext: bytes

    @property
    def topic(self) -> str:
        """精确发布主题，不接受外部指定的路径。"""
        return f"plaza/v1/{self.sender}/{self.recipient}/{self.tag}"

    @property
    def response_topic(self) -> str:
        """反向主题由原路由推导，响应者不使用第三方提供的地址。"""
        return f"plaza/v1/{self.recipient}/{self.sender}/{self.tag}"

    def valid(self, *, sdp: bool = False) -> bool:
        """检查信令外层格式和资源上限，不能据此信任对端。

        :param sdp: 允许 M3 协商密文，具体动作在验签时再次限长。
        """
        return (
            self.sender != self.recipient
            and _USER.fullmatch(self.sender) is not None
            and _USER.fullmatch(self.recipient) is not None
            and _IDENTIFIER.fullmatch(self.tag) is not None
            and _IDENTIFIER.fullmatch(self.request_id) is not None
            and isinstance(self.ciphertext, bytes)
            and len(self.ciphertext) <= (MAX_SDP_BYTES if sdp else MAX_SIGNAL_BYTES)
            and _COMPACT.fullmatch(self.ciphertext) is not None
        )


def _admit(window: deque[float], now: float, limit: int) -> bool:
    """每个窗口只在所属线程更新，限制一秒内的收件或发布次数。

    :param window: 最近一秒内已接受的时刻。
    :param now: 当前单调时间。
    :param limit: 本方向的每秒上限。
    :return: 本次能否占用一个名额。
    """
    while window and now - window[0] >= 1:
        window.popleft()
    if len(window) >= limit:
        return False
    window.append(now)
    return True


def _connect(session: Session) -> None:
    """要求认证通过且没有恢复旧订阅。

    :param session: 本端的短会话。
    """
    ack = session.connect()
    if ack.kind == "connect" and ack.code in (134, 135, 138):
        raise Failure("signal_connect_denied")
    if ack != Receipt("connect", 0):
        raise Failure("signal_connect")


def _subscribe(session: Session, topic: str) -> None:
    """核实唯一订阅的实际 QoS，禁止静默降级。

    :param session: 本端已连接的 MQTT 会话。
    :param topic: 当前关系或邀请对应的收件过滤器。
    """
    ack = session.subscribe(topic)
    if ack.kind == "subscribe" and ack.code == 135:
        raise Failure("signal_subscribe_denied")
    if ack.kind != "subscribe" or ack.code != 1:
        raise Failure("signal_subscribe")


def _publish(session: Session, packet: Signal) -> None:
    """发送已通过路由与速率检查的信令，核对 PUBACK 结果。

    :param session: 本端已连接的 MQTT 会话。
    :param packet: 目标主题和响应属性均从已验证的信令推导。
    """
    ack = session.publish(
        packet.topic,
        packet.ciphertext,
        response=(packet.response_topic, bytes.fromhex(packet.request_id)),
    )
    if ack.kind == "publish" and ack.code == 16:
        raise Failure("signal_no_subscribers")
    if ack.kind == "publish" and ack.code == 135:
        raise Failure("signal_publish_denied")
    if ack.kind != "publish" or ack.code != 0:
        raise Failure("signal_publish")


def _decode(
    message: MQTTMessage,
    owner: str,
    accepts: Callable[[str, str], bool],
    *,
    sdp: bool,
) -> tuple[int, Signal] | None:
    """先核对目标与本机准入表，再验证响应属性和外层密文格式。

    :param message: 回调收到的不可信投递。
    :param owner: 当前登录账号。
    :param accepts: 按标签、来源及本机入站检查预算决定是否继续。
    :param sdp: 是否允许完整协商密文。
    :return: 有效的剩余秒数和待验签信令，其他投递返回空值。
    """
    props = message.properties
    if (
        message.qos != 1
        or message.retain
        or props is None
        or len(message.payload) > (MAX_SDP_BYTES if sdp else MAX_SIGNAL_BYTES)
    ):
        return None
    try:
        topic = message.topic
    except UnicodeDecodeError:
        return None
    if len(topic) > 100:
        return None
    parts = topic.split("/")
    if len(parts) != 5 or parts[:2] != ["plaza", "v1"]:
        return None
    sender, recipient, tag = parts[2:]
    if recipient != owner:
        return None
    expiry = getattr(props, "MessageExpiryInterval", None)
    request = getattr(props, "CorrelationData", None)
    if (
        type(expiry) is not int
        or not 1 <= expiry <= MESSAGE_TTL
        or not isinstance(request, bytes)
        or len(request) != 16
        or not accepts(tag, sender)
    ):
        return None
    packet = Signal(sender, recipient, tag, request.hex(), message.payload)
    if (
        not packet.valid(sdp=sdp)
        or getattr(props, "ResponseTopic", None) != packet.response_topic
    ):
        return None
    return expiry, packet


class SignalSession:
    """单节点短会话。操作方串行处理订阅与发布，Paho 回调线程仅校验和入队。"""

    def __init__(
        self, route: Route, account: Account, *, negotiation: bool = False
    ) -> None:
        """独占受测节点的本次连接，不接收匿名或外部指定的发布身份。

        :param route: 启动时固定的 TLS 或 WSS 路线。
        :param account: 当前设备自己的 MQTT 账户。
        :param negotiation: 仅在已配对的精确主题上收发完整 SDP。
        """
        self._owner = account.username
        self._negotiation = negotiation
        self._routes: dict[str, str | None] = {}
        self._incoming: deque[float] = deque()
        self._outgoing: deque[float] = deque()
        self._queue: Queue[tuple[float, Signal]] = Queue(maxsize=32)
        self._session = Session(route, account, on_signal=self._collect)

    def __enter__(self) -> Self:
        """只有收到成功的全新 CONNACK，才能交给调用者使用。"""
        try:
            _connect(self._session)
            return self
        except BaseException:
            self._session.__exit__(None)
            raise

    def __exit__(self, exc_type: object, *args: object) -> None:
        """正常断开、停止回调，再清除当前连接的订阅及剩余密文。"""
        self._session.__exit__(exc_type, *args)
        self._routes.clear()
        self._queue = Queue(maxsize=32)

    @property
    def released(self) -> bool:
        """退出信令上下文后检查本地订阅和底层连接均已释放。"""
        return not self._routes and self._session.released

    def listen(self, tag: str, sender: str | None = None) -> None:
        """订阅并等待 SUBACK。已打开的邀请仅能收窄到特定申请方。

        :param tag: 本轮邀请或已登记的关系标签。
        :param sender: 唯一对端用户名，只有等待新邀请申请时可省略。
        """
        if (
            (self._negotiation and sender is None)
            or not _IDENTIFIER.fullmatch(tag)
            or (
                sender is not None
                and (sender == self._owner or not _USER.fullmatch(sender))
            )
        ):
            raise Failure("signal_route")
        if not self._session.active:
            raise Failure("signal_disconnected")
        if tag in self._routes:
            current = self._routes[tag]
            if current is not None and current != sender:
                raise Failure("signal_conflict")
            self._routes[tag] = sender
            return
        if len(self._routes) >= 10:
            raise Failure("signal_subscription_limit")
        # 防止网络线程在 SUBACK 之后、操作线程取到回执之前漏掉首包。
        self._routes[tag] = sender
        try:
            _subscribe(self._session, f"plaza/v1/{sender or '+'}/{self._owner}/{tag}")
        except BaseException:
            self._routes.pop(tag)
            raise

    def _accepts(self, tag: str, peer: str) -> bool:
        """同时用于入队、出队和发布。收窄旧邀请时，队列中其他发件人的消息也失效。

        :param tag: 后续需要与签名比对的题标。
        :param peer: 对端 MQTT 用户名。
        """
        return tag in self._routes and self._routes.get(tag) in (None, peer)

    def send(self, packet: Signal) -> None:
        """仅在反向主题已订阅时投递，PUBACK 成功不代表对端批准。

        :param packet: 由上层签名并加密给对端的消息。
        """
        if (
            not packet.valid(sdp=self._negotiation)
            or packet.sender != self._owner
            or not self._accepts(packet.tag, packet.recipient)
        ):
            raise Failure("signal_route")
        if not self._session.active:
            raise Failure("signal_disconnected")
        if not _admit(self._outgoing, monotonic(), PUBLISH_LIMIT):
            raise Failure("signal_send_rate")
        _publish(self._session, packet)

    def _inspect(self, tag: str, peer: str) -> bool:
        """在匹配较长的密文前限制检查量，避免无效信封无限占用回调线程。

        :param tag: 对端声称的关系或邀请标签。
        :param peer: 主题中的来源账户。
        """
        return self._accepts(tag, peer) and _admit(self._incoming, monotonic(), 16)

    def _collect(self, message: MQTTMessage) -> None:
        """丢弃错向、过期、保留、未登记及超限消息，永不根据来信触发回复。

        :param message: 网络线程收到的未受信 MQTT 5 消息。
        """
        now = monotonic()
        decoded = _decode(message, self._owner, self._inspect, sdp=self._negotiation)
        if decoded is None:
            return
        expiry, packet = decoded
        try:
            self._queue.put_nowait((now + expiry, packet))
        except Full:
            return

    def receive(self, timeout: float = 8.0) -> Signal:
        """在固定窗口内取出尚有效的密文。无关流量不延长调用者等待时间。

        :param timeout: 最长等待秒数。
        :return: 待解密并与签名字段比对的原始消息。
        """
        if not math.isfinite(timeout) or timeout < 0:
            raise ValueError("等待秒数无效")
        deadline = monotonic() + timeout
        while True:
            if not self._session.active:
                raise Failure("signal_disconnected")
            remaining = deadline - monotonic()
            if remaining <= 0:
                raise Failure("timeout_signal")
            try:
                expiry, packet = self._queue.get(timeout=min(0.2, remaining))
            except Empty:
                continue
            if monotonic() < expiry and self._accepts(packet.tag, packet.sender):
                return packet
