"""门店互联 M0 至 M6 的短时 MQTT 5 客户端。回环转接只替换 TCP 下一跳，TLS 始终由本机验证。"""

from __future__ import annotations

import re
import secrets
import socket
import ssl
from collections.abc import Callable
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path
from queue import Empty, Full, Queue
from time import monotonic
from typing import Self

from paho.mqtt import client as mqtt
from paho.mqtt.enums import CallbackAPIVersion
from paho.mqtt.packettypes import PacketTypes
from paho.mqtt.properties import Properties
from paho.mqtt.reasoncodes import ReasonCode
from paho.mqtt.subscribeoptions import SubscribeOptions

from .credentials import Account

# Paho 2.1 的 Properties 构造器缺少静态注解，限定本工具实际使用的报文类型参数。
_properties: Callable[[int], Properties] = Properties
_DEPLOYMENT = Path(__file__).resolve().parents[2] / "broker-host.txt"
_TIMEOUT = 8
MESSAGE_TTL = 30


class Failure(RuntimeError):
    """只携带内部固定原因，禁止将服务端原文及敏感字段带到回执。"""


@dataclass(frozen=True)
class Route:
    """连接目标只在启动时组装，转接端口仅允许本机回环。"""

    ca: Path
    wss: bool = False
    via: int | None = None
    local: bool = False

    @cached_property
    def host(self) -> str:
        """返回同时用于 SNI 和证书校验的固定主机名。"""
        if self.local:
            return "localhost"
        host = _DEPLOYMENT.read_text(encoding="ascii").strip()
        if not re.fullmatch(
            r"[a-z0-9][a-z0-9-]{0,62}\.ala\.cn-hangzhou\.emqxsl\.cn", host
        ):
            raise ValueError("请核对本机的杭州 MQTT 实例域名")
        return host

    @property
    def port(self) -> int:
        """返回应用协议对应的目标服务端口。"""
        return 8084 if self.wss else 8883

    def context(self) -> ssl.SSLContext:
        """仅信任选定 CA，保留系统 TLS 主机名强校验。"""
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.minimum_version = ssl.TLSVersion.TLSv1_2
        context.load_verify_locations(cafile=str(self.ca))
        return context

    def dial(self) -> socket.socket:
        """建立有超时的 TCP 连接。手机中转本身不持有登录凭据。"""
        target = (
            ("127.0.0.1", self.via) if self.via is not None else (self.host, self.port)
        )
        return socket.create_connection(target, timeout=_TIMEOUT)

    def probe(self) -> str:
        """先验证真实证书，再检查不可信 CA 和错误主机名是否被明确拒绝。

        :return: 选定的 TLS 版本。应用协议由 MQTT CONNECT 另行确认。
        """
        with (
            self.dial() as raw,
            self.context().wrap_socket(raw, server_hostname=self.host) as tls,
        ):
            version = tls.version()
            if not version:
                raise Failure("tls_version")
        with self.dial() as raw:
            try:
                with ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT).wrap_socket(
                    raw, server_hostname=self.host
                ):
                    raise Failure("untrusted_ca_accepted")
            except ssl.SSLCertVerificationError as exc:
                if exc.verify_code not in (18, 19, 20, 21):
                    raise
        with self.dial() as raw:
            try:
                with self.context().wrap_socket(
                    raw, server_hostname="plaza.test.invalid"
                ):
                    raise Failure("wrong_hostname_accepted")
            except ssl.SSLCertVerificationError as exc:
                if exc.verify_code != 62:
                    raise
                return version


@dataclass(frozen=True)
class Inbox:
    """已登记的收件路由。命中后仍须另行验签与授权，不能据此直接执行业务。"""

    recipient: str
    allowed: frozenset[tuple[str, str]]

    def accepts(self, topic: str, *, retained: bool) -> bool:
        """只接收明确登记的来源与标签，拒绝保留、空层和相似前缀。

        :param topic: Broker 实际交付的完整主题。
        :param retained: 经 retainAsPublished 保留的标记。
        :return: 是否允许进入后续协议验证。
        """
        parts = topic.split("/")
        if retained or len(parts) != 5 or parts[:2] != ["plaza", "v1"]:
            return False
        sender, recipient, tag = parts[2:]
        return (
            recipient == self.recipient
            and bool(re.fullmatch("[a-f0-9]{32}", tag))
            and (sender, tag) in self.allowed
        )


class _Client(mqtt.Client):
    """固定 Paho 2.1 的建连入口，以保留 WebSocket Host、SNI 和证书检查。"""

    def __init__(self, route: Route, client_id: str) -> None:
        """创建不自动重连的独立客户端。

        :param route: 本次验证的 TLS 路径。
        :param client_id: 随机客户端标识。
        """
        self.route = route
        self.mqtt_sent_bytes = 0
        self.mqtt_received_bytes = 0
        super().__init__(
            CallbackAPIVersion.VERSION2,
            client_id,
            protocol=mqtt.MQTTv5,
            transport="websockets" if route.wss else "tcp",
            reconnect_on_failure=False,
        )
        self.connect_timeout = _TIMEOUT
        self.tls_set_context(route.context())
        if route.wss:
            self.ws_set_options(path="/mqtt")

    def close(self) -> None:
        """退出 I/O 线程后立即释放 Paho 2.1 的传输和回环唤醒套接字。

        loop_stop 只等待线程。Session 与回调存在循环引用，不能等待析构时才释放。
        """
        try:
            self.disconnect()
        finally:
            self.loop_stop()
            self._reset_sockets()

    def _sock_recv(self, bufsize: int) -> bytes:
        """累计 Paho 从传输层成功读取的 MQTT 报文字节，不含 TLS 和 WebSocket 封装。

        :param bufsize: Paho 请求的最大读取字节数。
        :return: 原始读取结果，保持阻塞、短读及错误语义。
        """
        data = super()._sock_recv(bufsize)
        self.mqtt_received_bytes += len(data)
        return data

    def _sock_send(self, buf: bytes) -> int:
        """按应用层实际写入字节计量，短写的剩余部分由 Paho 继续处理。

        :param buf: Paho 本次交给传输层的报文片段。
        :return: 本次成功交付的字节数。
        """
        sent = super()._sock_send(buf)
        self.mqtt_sent_bytes += sent
        return sent

    def _create_socket_connection(self) -> socket.socket:
        """只控制底层 TCP 下一跳，不接受环境变量指定的代理。"""
        return self.route.dial()


@dataclass(frozen=True)
class Receipt:
    """回执区分协议确认、服务端明确断开与本地链路失败。"""

    kind: str
    code: int
    mid: int = 0


class Session:
    """一次一个在途动作，按消息编号核实回执，独立收件队列验证实际投递。"""

    def __init__(
        self,
        route: Route,
        account: Account | None,
        *,
        client_id: str | None = None,
        will: tuple[str, bytes] | None = None,
        inbox: Inbox | None = None,
        on_signal: Callable[[mqtt.MQTTMessage], None] | None = None,
    ) -> None:
        """初始化短会话，账号和遗嘱只能取自实验输入。

        :param route: 受信服务和传输方式。
        :param account: 独立测试账户，缺省仅用于匿名拒绝验证。
        :param client_id: 会话接管验证才复用同一个测试标识。
        :param inbox: 有明确收件路由时，同时检查客户端过滤结果。
        :param on_signal: M2 与 M3 使用独立的密文入站检查，不与 M1 观察队列混用。
        :param will: 仅遗嘱隔离验证使用的测试主题与随机标记。
        """
        if inbox is not None and (
            account is None or inbox.recipient != account.username
        ):
            raise ValueError("本机收件箱与登录账户不匹配")
        self._inbox = inbox
        self._on_signal = on_signal
        self.route = route
        self._acks: Queue[Receipt] = Queue(maxsize=16)
        self._messages: Queue[tuple[bytes, bytes, bool]] = Queue(maxsize=32)
        self._forbidden: set[tuple[bytes, bytes]] = set()
        self._breach = False
        self._overflow = False
        self._client = _Client(route, client_id or secrets.token_hex(11))
        if account:
            self._client.username_pw_set(account.username, account.password)
        if will:
            expiry = _properties(PacketTypes.WILLMESSAGE)
            expiry.MessageExpiryInterval = 10
            self._client.will_set(*will, qos=1, retain=False, properties=expiry)
        self._client.on_connect = self._connected
        self._client.on_disconnect = self._disconnected
        self._client.on_subscribe = self._subscribed
        self._client.on_unsubscribe = self._unsubscribed
        self._client.on_publish = self._published
        self._client.on_message = self._received

    def _push(self, receipt: Receipt) -> None:
        """有界记录协议回执，溢出时整轮失败。

        :param receipt: 不含服务端文本的判定依据。
        """
        try:
            self._acks.put_nowait(receipt)
        except Full:
            self._overflow = True

    def _connected(
        self,
        client: mqtt.Client,
        data: object,
        flags: mqtt.ConnectFlags,
        reason: ReasonCode,
        props: Properties | None,
    ) -> None:
        """记录 CONNACK，恢复旧会话视为违反本轮隔离规则。"""
        self._push(
            Receipt(
                "unexpected_session" if flags.session_present else "connect",
                reason.value,
            )
        )

    def _disconnected(
        self,
        client: mqtt.Client,
        data: object,
        flags: mqtt.DisconnectFlags,
        reason: ReasonCode,
        props: Properties | None,
    ) -> None:
        """明确区分远端 DISCONNECT 与网络中断。"""
        self._push(
            Receipt(
                "disconnect" if flags.is_disconnect_packet_from_server else "lost",
                reason.value,
            )
        )

    def _subscribed(
        self,
        client: mqtt.Client,
        data: object,
        mid: int,
        reasons: list[ReasonCode],
        props: Properties | None,
    ) -> None:
        """本工具每次只提交一个订阅，必须收到唯一对应的授权结果。"""
        self._push(
            Receipt("subscribe", reasons[0].value if len(reasons) == 1 else -1, mid)
        )

    def _unsubscribed(
        self,
        client: mqtt.Client,
        data: object,
        mid: int,
        reasons: list[ReasonCode],
        props: Properties | None,
    ) -> None:
        """按单个过滤器的 UNSUBACK 核实撤销，缺少原因码也不能算成功。"""
        self._push(
            Receipt("unsubscribe", reasons[0].value if len(reasons) == 1 else -1, mid)
        )

    def _published(
        self,
        client: mqtt.Client,
        data: object,
        mid: int,
        reason: ReasonCode,
        props: Properties,
    ) -> None:
        """记录 QoS 1 发送回执，不能以此代替接收端检查。"""
        self._push(Receipt("publish", reason.value, mid))

    def _received(
        self, client: mqtt.Client, data: object, message: mqtt.MQTTMessage
    ) -> None:
        """优先交给 M2 与 M3 的密文入口，M1 仅暂存有界测试标记，均不记录消息原文。"""
        if self._on_signal is not None:
            self._on_signal(message)
            return
        if len(message.payload) != 24 or len(message.topic) > 200:
            return
        if (message.topic.encode(), message.payload) in self._forbidden:
            self._breach = True
        try:
            self._messages.put_nowait(
                (message.topic.encode(), message.payload, message.retain)
            )
        except Full:
            self._overflow = True

    def receipt(self, kind: str, mid: int = 0, *, timeout: float = _TIMEOUT) -> Receipt:
        """等待请求对应的回执，超时、意外断线或错序均不能视为拒绝生效。

        :param kind: 预期回执类型。
        :param mid: 预期报文序号。
        :param timeout: 本次等待的最大秒数。
        :return: 对应回执或服务端断开原因。
        """
        try:
            ack = self._acks.get(timeout=timeout)
        except Empty:
            raise Failure("timeout_" + kind) from None
        if self._overflow or (
            ack.kind not in ("disconnect", "lost")
            and (ack.kind, ack.mid) != (kind, mid)
        ):
            raise Failure("unexpected_" + kind)
        return ack

    def connect(self) -> Receipt:
        """建立不保留离线会话的 MQTT 5 连接，返回实际 CONNACK。"""
        props = _properties(PacketTypes.CONNECT)
        props.SessionExpiryInterval = 0
        props.MaximumPacketSize = 65536
        result = self._client.connect(
            self.route.host,
            self.route.port,
            keepalive=15,
            clean_start=True,
            properties=props,
        )
        if (
            result != mqtt.MQTT_ERR_SUCCESS
            or self._client.loop_start() != mqtt.MQTT_ERR_SUCCESS
        ):
            raise Failure("start")
        return self.receipt("connect")

    def subscribe(self, topic: str) -> Receipt:
        """订阅单个过滤器，拒绝回放旧的保留消息。

        :param topic: 本次实验的过滤器。
        :return: 与请求报文编号一致的 SUBACK 或断开结果。
        """
        options = SubscribeOptions(qos=1, retainAsPublished=True, retainHandling=2)
        status, mid = self._client.subscribe(topic, options=options)
        if status != mqtt.MQTT_ERR_SUCCESS or mid is None:
            raise Failure("subscribe")
        return self.receipt("subscribe", mid)

    def unsubscribe(self, topic: str) -> Receipt:
        """释放一个旧过滤器并等待与报文编号对应的 UNSUBACK。

        :param topic: 由本机已获准订阅集合选出的过滤器。
        :return: 服务端对这次撤销的结果。
        """
        status, mid = self._client.unsubscribe(topic)
        if status != mqtt.MQTT_ERR_SUCCESS or mid is None:
            raise Failure("unsubscribe")
        return self.receipt("unsubscribe", mid)

    @property
    def mqtt_sent_bytes(self) -> int:
        """返回含控制报文、主题和属性的 MQTT 上行字节。"""
        return self._client.mqtt_sent_bytes

    @property
    def mqtt_received_bytes(self) -> int:
        """返回含控制报文、主题和属性的 MQTT 下行字节。"""
        return self._client.mqtt_received_bytes

    @property
    def active(self) -> bool:
        """确认连接仍然有效且回执队列没有溢出。"""
        return self._client.is_connected() and not self._overflow

    def publish(
        self,
        topic: str,
        token: bytes,
        *,
        retain: bool = False,
        response: tuple[str, bytes] | None = None,
    ) -> Receipt:
        """发送短期随机测试标记，只有显式保留隔离测试启用 retain。

        :param topic: 本轮独立测试主题。
        :param token: 随机标记或信令密文，空值用于撤回本工具的保留消息。
        :param response: 从已知投递双方计算的反向主题和关联编号。
        :param retain: 是否进行保留消息专项检查。
        :return: PUBACK 或断开结果。
        """
        props = _properties(PacketTypes.PUBLISH)
        props.MessageExpiryInterval = 10 if retain else MESSAGE_TTL
        if response is not None:
            if retain:
                raise Failure("signal_retained")
            props.ResponseTopic, props.CorrelationData = response
        info = self._client.publish(
            topic, token, qos=1, retain=retain, properties=props
        )
        if info.rc != mqtt.MQTT_ERR_SUCCESS:
            raise Failure("publish")
        return self.receipt("publish", info.mid)

    def forbid(self, topic: str, token: bytes) -> None:
        """发送前登记不得送达的标记，持续检查到本轮会话关闭，包括迟到和变更保留位的投递。

        :param topic: 不应到达的测试主题。
        :param token: 独立随机标记。
        """
        self._forbidden.add((topic.encode(), token))

    def received(
        self,
        topic: str,
        token: bytes,
        *,
        timeout: float,
        retain: bool | None = False,
        admit: bool = True,
    ) -> bool:
        """核查指定主题与随机负载的实际投递，断开的观察端不能证明隔离。

        :param topic: 精确主题。
        :param token: 当前步骤的唯一标记。
        :param timeout: 最长观察秒数。
        :param retain: 正向流程检查保留位，越权检测传入空值以接受任意标志。
        :param admit: 对有路由表的观察端，是否预期通过接收端过滤。
        :return: 实际匹配的原始投递结果。
        """
        deadline = monotonic() + timeout
        while True:
            if not self.active:
                raise Failure("observer_lost")
            remaining = deadline - monotonic()
            if remaining <= 0:
                return False
            try:
                sample = self._messages.get(timeout=min(0.2, remaining))
            except Empty:
                continue
            if sample[:2] == (topic.encode(), token) and (
                retain is None or sample[2] == retain
            ):
                if (
                    self._inbox
                    and self._inbox.accepts(sample[0].decode(), retained=sample[2])
                    != admit
                ):
                    raise Failure("inbox_filter")
                return True

    def abort(self) -> None:
        """只中断本工具自己的测试套接字，模拟遗嘱触发。"""
        stream = self._client.socket()
        if not isinstance(stream, socket.socket):
            raise Failure("will_requires_tcp")
        stream.shutdown(socket.SHUT_RDWR)

    def __enter__(self) -> Self:
        """进入后由调用端显式连接，以便分别验证正反例。"""
        return self

    @property
    def released(self) -> bool:
        """确认本机已无有效 MQTT 连接和网络套接字。"""
        return self._client.socket() is None and not self._client.is_connected()

    def __exit__(self, exc_type: object, *_: object) -> None:
        """关闭短会话并等待网络线程回收。"""
        self._client.close()
        if exc_type is None and self._breach:
            raise Failure("late_unauthorized_delivery")
        if exc_type is None and self._overflow:
            raise Failure("queue_overflow")
