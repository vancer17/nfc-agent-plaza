"""M4 在已验证的有序 DataChannel 中使用的受限消息及双向活性检查。

当前连接的协商摘要已经承诺 M2 关系、双方证明、授权范围和新挑战。序号仅在
本条有序连接中使用，不允许跨连接延用。外部输入不能指定 URL、任意方法或文件。
"""

import json
import secrets
import time
from dataclasses import dataclass

from plaza_rtc import DirectError

from .enrollment import canonical
from .relations import SKEW, Grant

HEARTBEAT_SECONDS = 15
_MISSES = 3
_VIDEO = {"video.open", "video.start", "video.close"}


def _reject_number(value: str) -> None:
    """拒绝所有非整数字面量，包括 NaN 与无穷值。

    :param value: JSON 解码器发现的数值。
    """
    raise ValueError("非整数")


@dataclass(frozen=True, repr=False)
class Frame:
    """已核实方向、序号和时限的单条消息。每个请求的序号即该会话中的请求号。"""

    seq: int
    op: str
    reply: int
    until: int
    body: dict[str, object]

    def check_time(self) -> None:
        """在执行及交付前拒绝超时的旧请求。"""
        if time.time_ns() // 1_000_000 >= self.until:
            raise DirectError("expired")


class ControlCodec:
    """一条有序连接的严格编码器，绑定已确认方向及单项合成授权。"""

    def __init__(
        self, binding: str, grant: Grant, requester: bool, *, watch: bool
    ) -> None:
        """绑定双方已经核对的参数。

        :param binding: 直连协商的完整摘要。
        :param grant: 成对关系的本地只读授权。
        :param requester: 本端是否为接收方 B。
        :param watch: 双端显式批准的独立合成画面试验。
        """
        self._binding = binding
        self._grant = grant
        self._receiver = requester
        self._watch = watch
        self.sent = 0
        self.deadline = 0
        self._received = 0

    def budget(self, op: str) -> int:
        """本地确定每种动作的最大等待秒数。

        :param op: 消息类型。
        """
        if op in _VIDEO:
            if not self._watch:
                raise DirectError("authorization")
            return 15
        if op in {"ping", "pong"}:
            return HEARTBEAT_SECONDS
        if op in {self._grant.action, "open", "finish"}:
            return 3
        raise DirectError("operation")

    def _check(self, op: str, reply: int, requester: bool) -> None:
        """仅 B 可请求查询与观看，A 只能对这些操作应答。

        :param op: 已知动作。
        :param reply: 关联的对方请求序号，主动发送时为零。
        :param requester: 消息的发送者是否为 B。
        """
        if op in {"ping", "pong", "open"}:
            if (op == "pong") != bool(reply):
                raise DirectError("correlation")
        elif requester == bool(reply):
            raise DirectError("direction")

    def encode(
        self, op: str, body: dict[str, object], *, response: Frame | None = None
    ) -> str:
        """生成下一条消息，响应不能延长请求有效期。

        :param op: 当前允许的动作。
        :param body: 该动作的受限参数。
        :param response: 所答复的请求，主动发送时为空。
        """
        lifetime = self.budget(op)
        reply = response.seq if response else 0
        self._check(op, reply, self._receiver)
        until = time.time_ns() // 1_000_000 + lifetime * 1000
        if response:
            response.check_time()
            if response.op != ("ping" if op == "pong" else op):
                raise DirectError("correlation")
            until = min(response.until, until)
        wire = canonical(
            {
                "v": 1,
                "session": self._binding,
                "from": "B" if self._receiver else "A",
                "resource": self._grant.resource,
                "version": self._grant.version,
                "seq": self.sent + 1,
                "op": op,
                "reply": reply,
                "until": until,
                "body": body,
            }
        )
        if len(wire) > (65536 if op == "video.open" else 16384):
            raise DirectError("oversize")
        self.sent += 1
        self.deadline = until
        return wire.decode("ascii")

    def decode(self, text: str) -> Frame:
        """只接受规范编码，拒绝重放、错向、过期、字段扩张及数值类型混淆。

        :param text: 来自已认证控制通道的一条有界文本。
        """
        if not text.isascii() or len(text) > 65536:
            raise DirectError("oversize")
        try:
            data = json.loads(
                text, parse_float=_reject_number, parse_constant=_reject_number
            )
            if not isinstance(data, dict) or canonical(data).decode("ascii") != text:
                raise ValueError("非规范帧")
            body = data.pop("body")
            op = data.pop("op")
            reply = data.pop("reply")
            until = data.pop("until")
        except (KeyError, ValueError, RecursionError, OverflowError):
            raise DirectError("protocol") from None
        if (
            not isinstance(op, str)
            or not isinstance(body, dict)
            or type(reply) is not int
            or not 0 <= reply <= self.sent
            or type(until) is not int
            or (op != "video.open" and len(text) > 16384)
            or canonical(data)
            != canonical(
                {
                    "v": 1,
                    "session": self._binding,
                    "from": "A" if self._receiver else "B",
                    "resource": self._grant.resource,
                    "version": self._grant.version,
                    "seq": self._received + 1,
                }
            )
        ):
            raise DirectError("protocol")
        budget = self.budget(op)
        if until > time.time_ns() // 1_000_000 + (budget + SKEW) * 1000:
            raise DirectError("expired")
        self._check(op, reply, not self._receiver)
        frame = Frame(self._received + 1, op, reply, until, body)
        frame.check_time()
        self._received = frame.seq
        return frame


class Heartbeat:
    """每个端点独立追踪自己的挑战，收到对端其他消息不能清除漏答计数。"""

    def __init__(self) -> None:
        """首次检查立即生成挑战，后续使用单调时钟。"""
        self._next: float | None = None
        self._pending: tuple[int, str] | None = None
        self._missed = 0
        self.verified = 0

    def tick(self, now: float, seq: int) -> str | None:
        """根据实际经过的时间结算漏答次数，包含事件循环长时间挂起。

        :param now: 当前单调时间。
        :param seq: 即将分配的发送序号。
        """
        if self._next is not None:
            if now < self._next:
                return None
            elapsed = 1 + int((now - self._next) // HEARTBEAT_SECONDS)
            self._missed += elapsed if self._pending else elapsed - 1
            if self._missed >= _MISSES:
                raise DirectError("heartbeat")
        self._next = now + HEARTBEAT_SECONDS
        nonce = secrets.token_hex(16)
        self._pending = (seq, nonce)
        return nonce

    def accept(self, reply: int, nonce: str, now: float) -> None:
        """只核销当期挑战，过期或重复的确认一律拒绝。

        :param reply: 关联的本端请求序号。
        :param nonce: 本端产生且由对端回送的随机数。
        :param now: 当前单调时间。
        """
        if self._next is None or now >= self._next or self._pending != (reply, nonce):
            raise DirectError("heartbeat")
        self.verified += 1
        self._pending = None
        self._missed = 0
