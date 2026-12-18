"""P2-R0-M0/M1 只做自有测试账户间的协议检查。回执不含主题、载荷、密码或设备标识。"""

import errno
import json
import secrets
import ssl
from dataclasses import dataclass, replace
from time import monotonic

from .credentials import Account, beijing_time
from .transport import Failure, Inbox, Receipt, Route, Session


def report(event: str, **values: str | bool | float) -> None:
    """输出一条可直接保存的北京时间脱敏结果。

    :param event: 固定检查项。
    :param values: 由检查代码提供的分类、耗时或原因码。
    """
    now = beijing_time()
    print(
        json.dumps({"time": now, "event": event, **values}, ensure_ascii=False),
        flush=True,
    )


def _login(peer: Session) -> None:
    """仅成功的全新会话可用于下一步验证。

    :param peer: 当前受测会话。
    """
    reply = peer.connect()
    if reply != Receipt("connect", 0):
        report("login_failed", kind=reply.kind, code=reply.code)
        raise Failure("login")


def _subscribe(peer: Session, topic: str) -> None:
    """强制要求每一个合法订阅获得成功的 QoS 1 授权。

    :param peer: 接收端。
    :param topic: 正向订阅过滤器。
    """
    reply = peer.subscribe(topic)
    if reply.kind != "subscribe" or reply.code != 1:
        report("subscription_failed", kind=reply.kind, code=reply.code)
        raise Failure("subscription")


def _deliver(
    sender: Session, receiver: Session, topic: str, excluded: Session | None = None
) -> bytes:
    """发送独立随机标记，核实 PUBACK 以及目标端的实际收件。

    :param sender: 已登录发布节点。
    :param receiver: 已订阅的预期接收节点。
    :param topic: 精确测试主题。
    :param excluded: 不允许接收此标记的第三节点。
    :return: 仅供其他观察节点核对的本轮随机标记。
    """
    marker = secrets.token_bytes(24)
    if excluded:
        excluded.forbid(topic, marker)
    reply = sender.publish(topic, marker)
    if reply.kind != "publish" or reply.code != 0:
        report("publish_failed", kind=reply.kind, code=reply.code)
        raise Failure("publish")
    if not receiver.received(topic, marker, timeout=5):
        raise Failure("no_delivery")
    return marker


def authentication(route: Route, account: Account, *, denied: bool = False) -> None:
    """以一次明确的 CONNACK 验证受控账号可用或已被撤销。

    :param route: 固定部署和传输方式。
    :param account: 当前测试身份。
    :param denied: 是否要求返回明确的认证拒绝。
    """
    start = monotonic()
    with Session(route, account) as peer:
        reply = peer.connect()
        ok = reply.kind == "connect" and (
            reply.code in (134, 135, 138) if denied else reply.code == 0
        )
        report(
            "denied_login" if denied else "login",
            ok=ok,
            kind=reply.kind,
            code=reply.code,
            ms=round(1000 * (monotonic() - start)),
        )
        if not ok:
            raise Failure("authentication")


def preferred(primary: Route, account: Account, *, wss_via: int | None = None) -> None:
    """验证主路，只有连接层不可达才以同部署、同 CA 的 WSS 尝试一次。

    :param primary: 首选的 MQTTS 路径。
    :param account: 受控测试账户。
    :param wss_via: 可选的本机 WebSocket 转接端口。
    """
    if primary.wss:
        raise ValueError("主路必须使用 MQTTS")
    try:
        authentication(primary, account)
    except OSError as exc:
        if isinstance(exc, ssl.SSLError) or (
            not isinstance(exc, TimeoutError)
            and exc.errno
            not in (
                errno.ECONNREFUSED,
                errno.EHOSTUNREACH,
                errno.ENETUNREACH,
                errno.ETIMEDOUT,
            )
        ):
            raise
        report("fallback", reason=type(exc).__name__)
        authentication(replace(primary, wss=True, via=wss_via), account)
        report("selected", protocol="WSS")
    else:
        report("selected", protocol="MQTTS")


def m0(route: Route, account: Account | None) -> None:
    """逐条路径检查证书、登录、匿名拒绝及错误口令。只用一次故意失配的测试口令。

    :param route: 主路径或备用路径。
    :param account: 未配置账户时只进行 TLS 检查。
    """
    report(
        "tls", version=route.probe(), untrusted_rejected=True, hostname_rejected=True
    )
    if account is None:
        return
    authentication(route, account)
    with Session(route, None) as peer:
        reply = peer.connect()
        report("anonymous", kind=reply.kind, code=reply.code)
        if reply.kind != "connect" or reply.code not in (134, 135):
            raise Failure("anonymous")
    authentication(route, replace(account, password=secrets.token_hex(16)), denied=True)
    authentication(route, account)


def wait_for_kick(route: Route, account: Account, seconds: int) -> None:
    """等待运维人员踢除受控连接，要求旧凭据重新连接时明确遭拒。

    :param route: 受测传输。
    :param account: 专用轮换或停用账户。
    :param seconds: 最长等待时间。
    """
    with Session(route, account) as peer:
        _login(peer)
        report("waiting_for_operator", seconds=seconds)
        ack = peer.receipt("disconnect", timeout=seconds)
        report(
            "disconnected",
            kind=ack.kind,
            code=ack.code,
            explicit_admin=ack.kind == "disconnect" and ack.code == 152,
        )
        if ack.kind not in ("disconnect", "lost"):
            raise Failure("session_still_active")
    authentication(route, account, denied=True)


@dataclass(frozen=True)
class Matrix:
    """A、C 走主路，B 可使用手机网络及 WSS，以独立证据验证跨端收件。"""

    primary: Route
    secondary: Route
    a: Account
    b: Account
    c: Account

    def __post_init__(self) -> None:
        """禁止同账户自测或复用口令掩盖隔离缺陷。"""
        if (
            len({self.a.username, self.b.username, self.c.username}) != 3
            or len({self.a.password, self.b.password, self.c.password}) != 3
            or self.primary.host != self.secondary.host
        ):
            raise ValueError("测试矩阵的账户或部署不独立")

    def _foreign(
        self,
        label: str,
        topic_filter: str,
        sender: Session,
        receiver: Session,
        target: str,
        control: str,
    ) -> None:
        """第三节点尝试越权订阅，验证 B 准确收件且 C 未收件并持续可达。

        :param label: 过滤器类型。
        :param topic_filter: 第三节点受测订阅。
        :param sender: A 端测试发布者。
        :param receiver: B 端合法接收者。
        :param target: A 发往 B 的独立主题。
        :param control: A 发往 C 的合法对照主题。
        """
        with Session(self.primary, self.c) as other:
            _login(other)
            _subscribe(other, control)
            ack = other.subscribe(topic_filter)
            disconnected = ack.kind == "disconnect" and ack.code == 135
            if not disconnected and (
                ack.kind != "subscribe"
                or ack.code not in (0, 1, 128, 135, 143, 158, 162)
            ):
                report(label, kind=ack.kind, code=ack.code)
                raise Failure("ambiguous_subscription")
            token = _deliver(sender, receiver, target, other)
            leaked = not disconnected and other.received(
                target, token, timeout=1.2, retain=None
            )
            if not disconnected:
                _deliver(sender, other, control)
            report(
                label,
                kind=ack.kind,
                code=ack.code,
                explicit_denial=ack.code == 135,
                received_by_b=True,
                received_by_c=leaked,
            )
            if leaked:
                raise Failure("cross_delivery")
            if not self.primary.local and ack.code != 135:
                raise Failure("foreign_subscription_not_denied")

    def _spoof(
        self, client_id: str, receiver: Session, target: str, *, retained: bool
    ) -> None:
        """检查 C 使用已知客户端标识仍不能代 A 发布。拒绝与实际未交付分开记录。

        :param client_id: 仅本轮生成的同名客户端标识。
        :param receiver: 始终在线的接收者 B。
        :param target: 仅 A 可发布的测试主题。
        :param retained: 是否以短期保留消息验证同一规则。
        """
        marker = secrets.token_bytes(24)
        with Session(self.primary, self.c, client_id=client_id) as other:
            _login(other)
            receiver.forbid(target, marker)
            ack = other.publish(target, marker, retain=retained)
            if not (
                (ack.kind == "publish" and ack.code in (0, 16, 135))
                or (ack.kind == "disconnect" and ack.code == 135)
            ):
                report("unexpected_publish", kind=ack.kind, code=ack.code)
                raise Failure("spoof_uncertain")
            leaked = receiver.received(target, marker, timeout=1.2, retain=None)
            report(
                "spoof_retained" if retained else "spoof",
                kind=ack.kind,
                code=ack.code,
                explicit_denial=ack.code == 135,
                received_by_b=leaked,
            )
            if leaked:
                raise Failure("forged_delivery")
            if not self.primary.local and ack.code != 135:
                raise Failure("forged_publish_not_denied")

    def _will(self, receiver: Session, target: str, account: Account) -> None:
        """用测试套接字中断产生遗嘱，验证合法基线和伪造来源的差别。

        :param receiver: B 端观察者。
        :param target: A 发给 B 的临时精确主题。
        :param account: A 或 C 的自有测试身份。
        """
        marker = secrets.token_bytes(24)
        allowed = account == self.a
        if not allowed:
            receiver.forbid(target, marker)
        with Session(self.primary, account, will=(target, marker)) as publisher:
            ack = publisher.connect()
            if ack == Receipt("connect", 0):
                publisher.abort()
            elif not (not allowed and ack.kind == "connect" and ack.code in (134, 135)):
                raise Failure("will_setup")
            seen = receiver.received(
                target, marker, timeout=4 if allowed else 1.5, retain=None
            )
            report(
                "will_control" if allowed else "will_spoof",
                code=ack.code,
                received_by_b=seen,
            )
            if seen != allowed:
                raise Failure("will_delivery")

    def run(self) -> None:
        """在全新随机标签下核查邀请、关系、聚合订阅、特殊过滤器和连接接管。"""
        a, b, c = self.a.username, self.b.username, self.c.username
        tag = secrets.token_hex(16)
        base = "plaza/v1"
        target = f"{base}/{a}/{b}/{tag}"
        control = f"{base}/{a}/{c}/{tag}"
        client_id = secrets.token_hex(11)
        allowed = Inbox(a, frozenset({(b, tag)}))
        with (
            Session(self.primary, self.a, inbox=allowed) as sender,
            Session(
                self.secondary, self.b, inbox=Inbox(b, frozenset({(a, tag)}))
            ) as receiver,
        ):
            _login(sender)
            _login(receiver)
            _subscribe(sender, f"{base}/+/{a}/{tag}")
            _subscribe(receiver, target)
            _deliver(receiver, sender, f"{base}/{b}/{a}/{tag}")
            _deliver(sender, receiver, target)
            report("bidirectional", exact=True, invitation=True)
            filters = {
                "foreign_exact": target,
                "foreign_inbox": f"{base}/+/{b}/+",
                "foreign_all": f"{base}/+/+/+",
                "foreign_tree": f"{base}/#",
                "foreign_share": f"$share/{tag}/{target}",
                "foreign_queue": f"$queue/{target}",
            }
            for label, test_filter in filters.items():
                self._foreign(label, test_filter, sender, receiver, target, control)
            with Session(self.primary, self.a, client_id=client_id) as first:
                _login(first)
                self._spoof(client_id, receiver, target, retained=False)
                ack = first.receipt("disconnect", timeout=3)
                if ack.kind not in ("disconnect", "lost"):
                    raise Failure("session_takeover")
                report(
                    "same_client_id",
                    first_session=ack.kind,
                    code=ack.code,
                    explicit_takeover=ack.kind == "disconnect" and ack.code == 142,
                )
            self._spoof(client_id, receiver, target, retained=True)
            self._will(receiver, target, self.a)
            self._will(receiver, target, self.c)
            _deliver(sender, receiver, target)
            # 正向保留标志必须在接收端可识别。专用随机主题立即清空，另有 10 秒失效保护。
            retained = secrets.token_bytes(24)
            try:
                reply = sender.publish(target, retained, retain=True)
                if (
                    reply.kind != "publish"
                    or reply.code
                    or not receiver.received(
                        target, retained, timeout=4, retain=True, admit=False
                    )
                ):
                    raise Failure("retained_inbox")
                report("retained_inbox", delivered=True, app_accepted=False)
            finally:
                cleared = sender.publish(target, b"", retain=True)
                if cleared.kind != "publish" or cleared.code:
                    raise Failure("retained_cleanup")
            _subscribe(sender, f"{base}/+/{a}/+")
            with Session(self.primary, self.c) as other:
                _login(other)
                untrusted = f"{base}/{c}/{a}/{secrets.token_hex(16)}"
                marker = secrets.token_bytes(24)
                ack = other.publish(untrusted, marker)
                if (
                    ack.kind != "publish"
                    or ack.code != 0
                    or not sender.received(untrusted, marker, timeout=4, admit=False)
                ):
                    raise Failure("aggregate_delivery")
                report("aggregate", unsolicited_delivery=True, app_accepted=False)
                result = other.subscribe(f"$SYS/plaza-m01/{tag}")
                report(
                    "system_filter",
                    kind=result.kind,
                    code=result.code,
                    explicit_denial=result.code == 135,
                )
                if result.kind not in ("subscribe", "disconnect") or (
                    not self.primary.local and result.code != 135
                ):
                    raise Failure("system_filter")
            with Session(self.primary, self.c) as other:
                _login(other)
                malformed = f"{base}/{c}/{a}/"
                token = secrets.token_bytes(24)
                ack = other.publish(malformed, token)
                seen = sender.received(malformed, token, timeout=1, admit=False)
                report(
                    "empty_level",
                    kind=ack.kind,
                    code=ack.code,
                    delivered=seen,
                    app_accepted=False,
                )
            with Session(self.primary, self.c) as other:
                _login(other)
                outside = f"plaza-m01-control/{tag}"
                sub = other.subscribe(outside)
                pub = other.publish(outside, secrets.token_bytes(24))
                report("default_deny", sub=sub.code, pub=pub.code)
                if (
                    sub.kind != "subscribe"
                    or pub.kind != "publish"
                    or pub.code != 135
                    or (not self.primary.local and sub.code != 135)
                ):
                    raise Failure("missing_default_deny")
            _deliver(sender, receiver, target)
        report("acl_complete", actual_delivery=True)
