"""M3 在一条既有 M2 关系内进行一次完整的 WebRTC 协商。

复用签名、密封、投递和配对账本。校验顺序为当前授权、加密信封、轮次、完整 SDP、
DTLS 指纹，最后才将 SDP 交给 WebRTC 引擎。文件和 MQTT 入口使用相同的消息。
"""

import secrets
from hashlib import sha256

from .enrollment import canonical
from .pairing import Pairing, _hex
from .relations import Grant
from .signals import Signal


def _digest(fields: dict[str, object]) -> str:
    """对双端以同一顺序计算的协商材料求摘要。

    :param fields: 完整的本轮绑定字段。
    """
    return sha256(canonical(fields)).hexdigest()


class Negotiation:
    """每个实例只允许一次 Offer 和对应的一次 Answer，旧轮次不能恢复。"""

    def __init__(
        self,
        node: Pairing,
        reference: str,
        *,
        lab: bool = False,
        manual: bool = False,
        control: bool = False,
        recovery: bool = False,
        federation: bool = False,
    ) -> None:
        """锁定授权方向和唯一发起者，独立生成本端挑战。

        :param node: 已装载受信清单的本地节点。
        :param reference: M2 双端核对编号。
        :param lab: 仅供无默认路由的单机隔离单测使用。
        :param manual: 将文件交换与 MQTT 的协商上下文分开。
        :param control: 用不同握手摘要隔离 M4 控制连接与 M3 一次性问答。
        :param recovery: M5 禁止复用普通 M4 试验的协商证明。
        :param federation: R1 只接受已确认关系，隔离实际业务和试验通道。
        """
        self._node = node
        self._recovery = recovery
        self._row = node._book.find(reference)
        self._lab = lab
        self._carrier = "file" if manual else "mqtt"
        if control:
            self._carrier += "-control-v1"
        if recovery:
            if manual or not control:
                raise ValueError("恢复仅接受 MQTT 控制连接")
            self._carrier += "-recovery-v1"
        if federation:
            if lab or not recovery:
                raise ValueError("互联仅接受持续核验身份的正式网络连接")
            self._carrier += "-federation-v1"
        self._remote_nonce = ""
        peer = node._peer(self._row)
        self.peer = peer
        self.leader = node.peer.node < peer.node
        self.requester = node.peer.node != self._row.owner
        self.tag = self._row.tag
        self._nonce = secrets.token_hex(32)
        self._request = secrets.token_hex(16) if self.leader else ""
        self._generation = ""
        self._offer = ""
        self._binding = ""

    @property
    def grant(self) -> Grant:
        """读取已核实的本轮授权，禁止在同一连接中切换范围。"""
        self.check()
        return self._row.grant

    def check(self) -> None:
        """每次发送、接收和交付前重新核对授权与身份版本。"""
        if self._recovery:
            self._node._book.refresh()
        if self._node.active(self.tag) != self._row:
            raise ValueError("配对关系变化")

    def _send(self, action: str, body: dict[str, object]) -> Signal:
        """只发给关系中固定的对端。

        :param action: 本轮动作。
        :param body: 待签名的完整动作载荷。
        """
        self.check()
        return self._node._send(self.peer, self.tag, self._request, action, body)

    def _receive(
        self, packet: Signal, action: str, fields: set[str]
    ) -> dict[str, object]:
        """路由及身份不符时拒绝触及协商解析器。

        :param packet: 当前步骤收到的密文。
        :param action: 期望动作。
        :param fields: 精确允许的字段集合。
        """
        self.check()
        if packet.tag != self.tag or (
            self._request and packet.request_id != self._request
        ):
            raise ValueError("非本次协商")
        _, body = self._node._open(packet, action, fields, expected=self.peer)
        return body

    def hello(self) -> Signal:
        """发起方允许在未接触时重发同一挑战，每次重新签名加密。"""
        if not self.leader or self._generation:
            raise ValueError("当前不能发起协商")
        return self._send(
            "rtc_hello", {"relation": self._row.fingerprint, "nonce": self._nonce}
        )

    def _bind(self, left: str, right: str) -> None:
        """绑定双方挑战和唯一请求号，原配对指纹包含双方证明及授权版本。

        :param left: Offer 端挑战。
        :param right: Answer 端挑战。
        """
        self._generation = _digest(
            {
                "context": "plaza/rtc/v1",
                "carrier": self._carrier,
                "relation": self._row.fingerprint,
                "request": self._request,
                "initiator": left,
                "responder": right,
            }
        )

    def welcome(self, packet: Signal) -> Signal:
        """响应端只接受获准发起方的问候，生成新一轮证明。

        :param packet: 经授权关系投递的问候。
        """
        if self.leader or self._offer:
            raise ValueError("重复协商")
        body = self._receive(packet, "rtc_hello", {"relation", "nonce"})
        if body["relation"] != self._row.fingerprint:
            raise ValueError("不匹配的授权范围")
        incoming = _hex(body["nonce"], 64)
        if self._remote_nonce and incoming != self._remote_nonce:
            raise ValueError("问候挑战不一致")
        self._remote_nonce = incoming
        self._request = packet.request_id
        self._bind(incoming, self._nonce)
        return self._send(
            "rtc_welcome", {"generation": self._generation, "nonce": self._nonce}
        )

    def contact(self, packet: Signal) -> None:
        """核实对方已收到本轮随机挑战。

        :param packet: 响应端签名证明。
        """
        if not self.leader or self._generation:
            raise ValueError("非本次应答")
        body = self._receive(packet, "rtc_welcome", {"generation", "nonce"})
        self._bind(self._nonce, _hex(body["nonce"], 64))
        if body["generation"] != self._generation:
            self._generation = ""
            raise ValueError("挑战不匹配")

    def _description(self, sdp: str, offer: bool) -> dict[str, object]:
        """绑定描述全文、单张证书的指纹和上一阶段的摘要。

        :param sdp: 本轮原生协商描述。
        :param offer: 是否为 Offer。
        """
        from plaza_rtc import validate_sdp

        fingerprint = validate_sdp(sdp, offer=offer, lab=self._lab)
        return {
            "generation": self._generation,
            "offer": self._offer,
            "dtls": fingerprint,
            "sdp": sdp,
        }

    def _step(self, *, sending: bool) -> bool:
        """检查双方角色和本轮顺序，返回当前是否应处理 Offer。

        :param sending: 本次动作是否来自本机。
        """
        offer = not self._offer
        if not self._generation or self._binding or (self.leader == sending) != offer:
            raise ValueError("协商状态不匹配")
        return offer

    def _advance(self, body: dict[str, object], offer: bool) -> None:
        """只在完整验签后推进本轮，Answer 已包含 Offer 摘要。

        :param body: 规范化的协商载荷。
        :param offer: 是否处于 Offer 阶段。
        """
        if offer:
            self._offer = _digest(body)
        else:
            self._binding = _digest(body)

    def describe(self, sdp: str) -> Signal:
        """本地生成的描述也需满足相同约束。

        :param sdp: 已完成候选收集的描述。
        """
        offer = self._step(sending=True)
        body = self._description(sdp, offer)
        packet = self._send("rtc_offer" if offer else "rtc_answer", body)
        self._advance(body, offer)
        return packet

    def accept(self, packet: Signal) -> str:
        """收到匹配轮次、方向和完整指纹的描述后才能启动远端 ICE。

        :param packet: 对端协商密文。
        """
        offer = self._step(sending=False)
        body = self._receive(
            packet,
            "rtc_offer" if offer else "rtc_answer",
            {"generation", "offer", "dtls", "sdp"},
        )
        sdp = body["sdp"]
        if (
            body["generation"] != self._generation
            or body["offer"] != self._offer
            or not isinstance(sdp, str)
        ):
            raise ValueError("协商代次或引用不符")
        if self._description(sdp, offer) != body:
            raise ValueError("证书指纹不一致")
        self._advance(body, offer)
        return sdp

    @property
    def binding(self) -> str:
        """提供给已连接的直连通道再次核对的最终摘要。"""
        self.check()
        if not self._binding:
            raise ValueError("协商未完成")
        return self._binding
