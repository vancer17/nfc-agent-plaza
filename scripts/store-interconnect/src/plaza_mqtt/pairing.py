"""P2-R0-M2 一次性邀请、双端核对和最终状态恢复。只处理配对，未注册任何业务消息。"""

from __future__ import annotations

import hmac
import re
import secrets
import time
from dataclasses import asdict, dataclass, replace
from hashlib import sha256
from pathlib import Path

from .enrollment import canonical
from .identity import Identity, PeerIdentity
from .relations import MAX_GRANT, SKEW, Grant, Relation, Relations
from .signals import Signal
from .transport import MESSAGE_TTL, Failure

_INVITE_TTL = 300


def _digest(value: str) -> str:
    """对规范签名串或高熵邀请秘密计算摘要。

    :param value: 只在内存中处理的原始文本。
    """
    return sha256(value.encode("ascii")).hexdigest()


def _hex(value: object, length: int = 32) -> str:
    """拒绝可被解释为额外主题层、空值或通配符的标识。

    :param value: 待核实的消息字段。
    :param length: 规范长度。
    """
    if not isinstance(value, str) or not re.fullmatch(f"[0-9a-f]{{{length}}}", value):
        raise ValueError("配对标识错误")
    return value


def _window(issued: object, expires: object, ttl: int) -> int:
    """绝对时间使用 Unix 秒，展示由操作入口转为北京时间。

    :param issued: 签发时间。
    :param expires: 过期时间。
    :param ttl: 消息类型约定的固定生命周期。
    :return: 已验证的截止时间。
    """
    if (
        type(issued) is not int
        or type(expires) is not int
        or expires - issued != ttl
        or not issued - SKEW <= time.time() < expires
    ):
        raise ValueError("时间窗口无效")
    return expires


@dataclass(frozen=True, repr=False)
class Review:
    """核对信息，完整指纹始终入签，人工核对固定的 80 位短码。"""

    source: PeerIdentity
    receiver: PeerIdentity
    invitation: str
    request_id: str
    deadline: int
    grant: Grant
    fingerprint: str

    @property
    def code(self) -> str:
        """供双方通过独立渠道核对的分组指纹。"""
        return "-".join(self.fingerprint[i : i + 4] for i in range(0, 20, 4)).upper()

    def confirm(self, code: str, tag: str, peer: PeerIdentity) -> Relation:
        """管理员核对后固定关系范围和对端。

        :param code: 另一端提供的核对码。
        :param tag: 新生成的关系主题标签。
        :param peer: 关系对端。
        """
        if (
            not hmac.compare_digest(self.code.encode(), code.encode())
            or tag == self.invitation
        ):
            raise ValueError("指纹不一致或关系标签错误")
        return Relation(
            self.invitation,
            self.request_id,
            _hex(tag),
            self.source.node,
            peer.certificate,
            self.grant,
            self.fingerprint,
            self.deadline,
        )


@dataclass(frozen=True, repr=False)
class _Attempt:
    """一份签名邀请与一次独立申请，摘要绑定完整邀请及双方新随机数。"""

    source: PeerIdentity
    receiver: PeerIdentity
    invitation: str
    request_id: str
    deadline: int
    digest: str
    nonce: str

    def review(self, grant: Grant) -> Review:
        """将双方密钥、方向、邀请、申请及授权范围固定为同一份核对内容。

        :param grant: 来源端明确批准的单项试验范围。
        """
        if (
            not time.time() < min(grant.until, self.deadline)
            or grant.until > self.deadline - _INVITE_TTL + MAX_GRANT
        ):
            raise ValueError("授权或邀请过期")
        digest = sha256(
            canonical(
                {
                    "purpose": "plaza/pair/v1",
                    "attempt": asdict(self),
                    "grant": asdict(grant),
                }
            )
        ).hexdigest()
        return Review(
            self.source,
            self.receiver,
            self.invitation,
            self.request_id,
            self.deadline,
            grant,
            digest,
        )


class Pairing:
    """独立节点的短会话处理器。本地账本与身份清单跨进程保留，未完成邀请仅驻留内存。"""

    def __init__(
        self,
        device: Path,
        state: Path,
        issuer: Path,
        status: Path,
        broker: str,
        *,
        persistent: bool = False,
    ) -> None:
        """加载受信配置，不从二维码接受部署地址或签发公钥。

        :param device: M1 本机设备目录。
        :param state: 独占的配对状态目录。
        :param issuer: 受信签发公钥。
        :param status: 发证端签名的当前清单。
        :param broker: 本机受信部署名。
        :param persistent: 长期保留节点配对，产品必须独立校验每次业务授权。
        """
        self._identity = Identity.load(device, issuer, broker)
        self.peer = self._identity.peer
        self._book = Relations(
            state, self._identity, issuer, status, persistent=persistent
        )
        self._seen: dict[str, int] = {}

    def refresh(self) -> int:
        """重新核对节点身份和签名清单，返回有效期上界（Unix 毫秒）。"""
        self._book.refresh()
        return self._book.valid_until_ms

    def remote(self, relation: Relation) -> PeerIdentity:
        """验证关系对应的对端证书和当前成员资格。

        :param relation: 双端核对过的关系。
        """
        peer = self._peer(relation)
        self._book.check_peer(peer)
        return peer

    def _send(
        self, peer: PeerIdentity, tag: str, rid: str, kind: str, body: dict[str, object]
    ) -> Signal:
        """签名绑定不可变 MQTT 路由、关联标识、身份版本与时效，再对单个接收端加密。

        :param peer: 已验证接收者。
        :param tag: 邀请或关系标签。
        :param rid: 申请编号。
        :param kind: 固定配对动作。
        :param body: 本步骤的受限字段。
        """
        self._book.check_peer(peer)
        packet = Signal(self.peer.username, peer.username, tag, rid, b"")
        now = int(time.time())
        message = {
            "v": 1,
            "broker": self.peer.broker,
            "topic": packet.topic,
            "reply": packet.response_topic,
            "request": rid,
            "type": kind,
            "mid": secrets.token_hex(16),
            "iat": now,
            "exp": now + MESSAGE_TTL,
            "body": body,
        }
        return replace(
            packet,
            ciphertext=self._identity.seal(
                peer, message, sdp=kind in {"rtc_offer", "rtc_answer"}
            ),
        )

    def _open(
        self,
        packet: Signal,
        kind: str,
        fields: set[str],
        *,
        expected: PeerIdentity | None = None,
        decline: str | None = None,
    ) -> tuple[PeerIdentity, dict[str, object]]:
        """在状态变更前校验签名、投递属性、消息时效和防重放标识。

        :param packet: 受限 MQTT 收件。
        :param kind: 当前唯一可接受的动作。
        :param fields: 该动作的精确字段集合。
        :param expected: 首次申请后已核实的对端。
        :param decline: 允许对端在等待确认期间拒绝的完整指纹。
        """
        sdp = kind in {"rtc_offer", "rtc_answer"}
        if not packet.valid(sdp=sdp) or packet.recipient != self.peer.username:
            raise ValueError("信令收件人错误")
        peer, data = self._identity.open(packet.ciphertext, sdp=sdp)
        if peer.username != packet.sender or (expected and peer != expected):
            raise ValueError("信令来源错误")
        self._book.check_peer(peer)
        body = data.pop("body", None)
        mid = _hex(data.pop("mid", None))
        expiry = _window(data.pop("iat", None), data.pop("exp", None), MESSAGE_TTL)
        rejected = (
            expected is not None
            and decline is not None
            and data.get("type") == "decline"
            and body == {"fingerprint": decline}
        )
        if rejected:
            kind, fields = "decline", {"fingerprint"}
        if (
            type(data.get("v")) is not int
            or data
            != {
                "v": 1,
                "broker": self.peer.broker,
                "topic": packet.topic,
                "reply": packet.response_topic,
                "request": packet.request_id,
                "type": kind,
            }
            or not isinstance(body, dict)
            or set(body) != fields
        ):
            raise ValueError("信令动作或路由不匹配")
        now = time.time()
        self._seen = {key: end for key, end in self._seen.items() if end > now}
        if mid in self._seen or len(self._seen) >= 1024:
            raise ValueError("消息重复或超出容量")
        self._seen[mid] = expiry
        if rejected:
            raise Failure("peer_declined")
        return peer, body

    def invite(self, resource: str) -> tuple[Invitation, str]:
        """创建五分钟邀请。外部入口必须在收到 SUBACK 后才输出签名串。

        :param resource: 单个匿名测试资源，名称只在加密核对阶段展示。
        :return: 内存中的邀请与仅供带外传递的签名串。
        """
        issued = int(time.time())
        grant = Grant(resource, issued + MAX_GRANT)
        secret = secrets.token_hex(32)
        deadline = issued + _INVITE_TTL
        tag = secrets.token_hex(16)
        self._book.ensure_unused(tag)
        token = self._identity.sign(
            {
                "v": 1,
                "tag": tag,
                "nonce": secrets.token_hex(16),
                "secret": secret,
                "iat": issued,
                "exp": deadline,
                "scope": sha256(canonical(asdict(grant))).hexdigest(),
            }
        )
        return Invitation(
            self, tag, deadline, _digest(token), _digest(secret), grant
        ), token

    def join(self, token: str) -> tuple[Applicant, Signal]:
        """申请端核验邀请并将一次性秘密加密返回来源方。

        :param token: 通过带外渠道收到的签名串。
        """
        peer, payload = self._identity.verify(token)
        self._book.check_peer(peer)
        if (
            set(payload) != {"v", "tag", "nonce", "secret", "iat", "exp", "scope"}
            or type(payload["v"]) is not int
            or payload["v"] != 1
        ):
            raise ValueError("邀请字段错误")
        _hex(payload["nonce"])
        deadline = _window(payload["iat"], payload["exp"], _INVITE_TTL)
        tag = _hex(payload["tag"])
        self._book.ensure_unused(tag)
        rid = secrets.token_hex(16)
        attempt = _Attempt(
            peer, self.peer, tag, rid, deadline, _digest(token), secrets.token_hex(16)
        )
        claim = self._send(
            peer,
            tag,
            rid,
            "claim",
            {
                "secret": _hex(payload["secret"], 64),
                "digest": attempt.digest,
                "nonce": attempt.nonce,
            },
        )
        return Applicant(self, attempt, _hex(payload["scope"], 64)), claim

    def _peer(self, relation: Relation) -> PeerIdentity:
        """从本机固定的配对证明恢复对端公钥。

        :param relation: 待确认或已激活的本机记录。
        """
        return self._identity.verify_peer(relation.certificate)

    def _proof(self, packet: Signal, relation: Relation, kind: str) -> str:
        """在新主题核对双方签名确认与本轮挑战。

        :param packet: 关系主题收件。
        :param relation: 本地持久化的精确关系。
        :param kind: 预期的确认或恢复阶段。
        """
        if packet.tag != relation.tag or packet.request_id != relation.request_id:
            raise ValueError("确认与关系不匹配")
        _, body = self._open(
            packet,
            kind,
            {"fingerprint", "challenge"},
            expected=self._peer(relation),
            decline=relation.fingerprint if kind == "ack" else None,
        )
        if body["fingerprint"] != relation.fingerprint:
            raise ValueError("确认与关系不匹配")
        return _hex(body["challenge"])

    def pending(self, tag: str, *, retry: bool = False) -> Confirmation:
        """从接收端待确认记录生成新挑战，重启后只查询原配对结果。

        :param tag: 已持久化的新关系标签。
        :param retry: 最终结果丢失时改发只读状态查询。
        """
        row = self._book.get(tag, pending=True)
        if not retry and time.time() >= row.deadline:
            raise ValueError("确认已超时")
        challenge = secrets.token_hex(16)
        packet = self._send(
            self._peer(row),
            tag,
            row.request_id,
            "status" if retry else "ack",
            {"fingerprint": row.fingerprint, "challenge": challenge},
        )
        self._book.challenge(row, challenge)
        return Confirmation(self, row, challenge, packet)

    def _result(self, row: Relation, challenge: str) -> Signal:
        """只发送当前已生效的关系证明，附加原挑战避免旧回执替换本轮结果。

        :param row: 已核实的关系。
        :param challenge: 接收方挑战。
        """
        if self._book.get(row.tag) != row or row.owner != self.peer.node:
            raise ValueError("关系未生效")
        return self._send(
            self._peer(row),
            row.tag,
            row.request_id,
            "result",
            {"fingerprint": row.fingerprint, "challenge": challenge},
        )

    def answer_status(self, packet: Signal) -> Signal:
        """只答复已提交的关系，不能通过重试开通新授权。

        :param packet: 接收端在新主题上发来的加密状态查询。
        """
        row = self._book.get(packet.tag)
        return self._result(row, self._proof(packet, row, "status"))

    def resume_route(self, reference: str, *, source: bool) -> tuple[str, str]:
        """按非敏感核对编号恢复唯一的路由，避免通过命令行传递原标签。

        :param reference: 会话在本机展示的恢复编号。
        :param source: 来源只答复已提交关系，接收方只能查询待确认关系。
        """
        row = self._book.find(reference, source=source)
        return row.tag, self._peer(row).username

    def confirmed(self, reference: str) -> Relation:
        """通过非敏感恢复编号重新核实已完成关系。

        :param reference: 正式业务提交时保存的双方配对编号。
        """
        return self._book.find(reference)

    def active(self, tag: str) -> Relation:
        """取得本机已确认且未撤销的配对，不提供任意业务调用。

        :param tag: 关系路由。
        """
        return self._book.get(tag)

    def revoke(self, tag: str) -> None:
        """撤销实验关系，不会更改设备账户或其他连接。

        :param tag: 本地要撤销的关系。
        """
        self._book.revoke(tag)


class Invitation:
    """来源端单次邀请，内存只持有秘密摘要，任何新进程都不能继续审批。"""

    def __init__(
        self,
        node: Pairing,
        tag: str,
        deadline: int,
        digest: str,
        proof: str,
        grant: Grant,
    ) -> None:
        """由来源节点在签名时创建本轮状态。

        :param node: 来源端身份与账本。
        :param tag: 公开邀请标签。
        :param deadline: 确认期限。
        :param digest: 完整邀请摘要。
        :param proof: 秘密摘要。
        :param grant: 仅用于核对的单项范围。
        """
        self._node = node
        self.tag = tag
        self._deadline = deadline
        self._proof = proof
        self._digest = digest
        self._grant = grant
        self._reviews: dict[str, Review] = {}
        self._selected: Relation | None = None
        self._closed = False

    @property
    def deadline(self) -> int:
        """签名邀请到期的 Unix 秒。"""
        return self._deadline

    def _live(self) -> None:
        """过期、已取消或已消费的邀请不再接受状态变更。"""
        if self._closed or time.time() >= self._deadline:
            raise ValueError("邀请失效")

    def inspect(self, packet: Signal) -> tuple[Review, Signal]:
        """核对申请证明，仅返回加密核对信息。此时没有任何业务授权。

        :param packet: 未配对节点送达的申请。
        """
        self._live()
        if self._selected or packet.tag != self.tag or len(self._reviews) >= 8:
            raise ValueError("无法受理申请")
        peer, body = self._node._open(packet, "claim", {"digest", "nonce", "secret"})
        if (
            packet.request_id in self._reviews
            or body["digest"] != self._digest
            or not hmac.compare_digest(_digest(_hex(body["secret"], 64)), self._proof)
        ):
            raise ValueError("邀请证明错误")
        attempt = _Attempt(
            self._node.peer,
            peer,
            self.tag,
            packet.request_id,
            self._deadline,
            self._digest,
            _hex(body["nonce"]),
        )
        review = attempt.review(self._grant)
        self._reviews[review.request_id] = review
        return review, self._node._send(
            peer, self.tag, review.request_id, "review", asdict(self._grant)
        )

    def approve(self, review: Review, code: str) -> tuple[Relation, Signal]:
        """锁定唯一申请，返回收据供对端确认。只有收到新关系上的 ACK 才会开通。

        :param review: 完整核对对象，拒绝被替换的对端或授权字段。
        :param code: 来源端管理员独立核对的指纹。
        """
        self._live()
        if self._selected or self._reviews.get(review.request_id) != review:
            raise ValueError("无对应待确认申请")
        row = review.confirm(code, secrets.token_hex(16), review.receiver)
        self._node._book.reserve(row)
        self._selected = row
        self._reviews.clear()
        return row, self._node._send(
            review.receiver,
            self.tag,
            row.request_id,
            "receipt",
            {"fingerprint": row.fingerprint, "relation": row.tag},
        )

    def decline(self, review: Review) -> Signal:
        """拒绝所选申请并结束邀请，通知仅对该申请的接收节点有效。

        :param review: 尚未确认的核对信息。
        """
        self._live()
        if self._selected or self._reviews.get(review.request_id) != review:
            raise ValueError("无对应待确认申请")
        self.cancel()
        return self._node._send(
            review.receiver,
            self.tag,
            review.request_id,
            "decline",
            {"fingerprint": review.fingerprint},
        )

    def commit(self, packet: Signal) -> Signal:
        """接收对端批准证明，原子提交授权，返回绑定新挑战的最终结果。

        :param packet: 仅限所选接收节点发送的 ACK。
        """
        self._live()
        row = self._selected
        if row is None:
            raise ValueError("尚未选择申请")
        try:
            challenge = self._node._proof(packet, row, "ack")
        except Failure:
            self.cancel()
            raise
        self._node._book.activate(row)
        self._closed = True
        return self._node._result(row, challenge)

    def cancel(self) -> None:
        """取消未完成的本轮审批，已提交的授权需另行撤销。"""
        if not self._closed and self._selected:
            self._node.revoke(self._selected.tag)
        self._closed = True
        self._reviews.clear()


class Applicant:
    """接收端只保存本轮申请的核对上下文，不将邀请明文写入状态。"""

    def __init__(self, node: Pairing, attempt: _Attempt, scope: str) -> None:
        """核对上下文固定后，不能修改对端或共享范围。

        :param node: 接收节点。
        :param attempt: 此次申请。
        :param scope: 来源签名邀请中承诺的范围摘要。
        """
        self._node = node
        self._attempt = attempt
        self._scope = scope
        self._review: Review | None = None
        self._receipt: str | None = None
        self._closed = False

    @property
    def source(self) -> PeerIdentity:
        """已核验邀请的签发节点，供产品检查同主体配对清单。"""
        return self._attempt.source

    @property
    def deadline(self) -> int:
        """已核验邀请的截止时间（Unix 秒）。"""
        return self._attempt.deadline

    def _matches(self, packet: Signal) -> None:
        """拒绝切换邀请、跨申请及晚到的批准。

        :param packet: 本轮响应。
        """
        if (
            self._closed
            or packet.request_id != self._attempt.request_id
            or packet.tag != self._attempt.invitation
            or time.time() >= self._attempt.deadline
        ):
            raise ValueError("非本轮响应")

    def inspect(self, packet: Signal) -> Review:
        """核对签名范围摘要，并独立算出双方管理员应当核对的指纹。

        :param packet: A 的加密范围说明。
        """
        self._matches(packet)
        if self._review:
            raise ValueError("已经核对")
        _, body = self._node._open(
            packet,
            "review",
            {"resource", "until", "action", "version"},
            expected=self._attempt.source,
        )
        if sha256(canonical(body)).hexdigest() != self._scope:
            raise ValueError("共享范围发生变化")
        resource, until = body["resource"], body["until"]
        action, version = body["action"], body["version"]
        if (
            not isinstance(resource, str)
            or not isinstance(until, int)
            or not isinstance(action, str)
            or not isinstance(version, int)
        ):
            raise TypeError("共享范围字段错误")
        grant = Grant(resource, until, action, version)
        self._review = self._attempt.review(grant)
        return self._review

    def receipt(self, packet: Signal) -> str:
        """先在信令有效期内校验收据，随后人工核对仍受邀请期限限制。

        :param packet: 来源端签名批准的收据。
        :return: 供确认或拒绝使用的关系路由。
        """
        self._matches(packet)
        if self._review is None:
            raise ValueError("缺少范围核对")
        try:
            _, body = self._node._open(
                packet,
                "receipt",
                {"relation", "fingerprint"},
                expected=self._attempt.source,
                decline=self._review.fingerprint,
            )
        except Failure:
            self._closed = True
            raise
        if self._review.fingerprint != body["fingerprint"]:
            raise ValueError("核对内容不一致")
        if self._receipt is not None:
            raise ValueError("收据重复")
        self._receipt = _hex(body["relation"])
        if self._receipt == self._attempt.invitation:
            self._closed = True
            raise ValueError("关系路由未更新")
        return self._receipt

    def decline(self) -> Signal:
        """在已核实的关系主题上拒绝收据，终止本轮申请。"""
        if self._closed or self._review is None or self._receipt is None:
            raise ValueError("缺少审批收据")
        self._closed = True
        return self._node._send(
            self._attempt.source,
            self._receipt,
            self._attempt.request_id,
            "decline",
            {"fingerprint": self._review.fingerprint},
        )

    def approve(self, code: str) -> Relation:
        """核对管理员输入后持久化待确认状态，不提前开放读取。

        :param code: 接收端管理员独立核对的指纹。
        """
        if self._closed or self._review is None or self._receipt is None:
            raise ValueError("缺少审批收据")
        row = self._review.confirm(code, self._receipt, self._attempt.source)
        self._node._book.reserve(row)
        self._closed = True
        return row


@dataclass(frozen=True, repr=False)
class Confirmation:
    """接收端的最后一次挑战，仅匹配已提交结果后才允许使用。"""

    node: Pairing
    relation: Relation
    challenge: str
    packet: Signal

    def accept(self, result: Signal) -> None:
        """拒绝跨轮回执和迟到的旧挑战，原子激活本机关系。

        :param result: 来源端已生效证明。
        """
        if self.node._proof(result, self.relation, "result") != self.challenge:
            raise ValueError("并非此次最终确认")
        self.node._book.activate(self.relation, self.challenge)
