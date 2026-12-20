"""门店互联 P2-R0-M0–M6 独立实验入口，与原邮箱试验隔离。"""

from typing import TYPE_CHECKING

from .credentials import Account, generate
from .enrollment import enroll
from .fairness import FairQueue, PublishPacer
from .identity import Identity, PeerIdentity
from .invitation import (
    invitation_link,
    invitation_png,
    parse_invitation,
    read_invitation,
    write_invitation,
)
from .multiplex import Multiplex
from .negotiation import Negotiation
from .pairing import Applicant, Confirmation, Invitation, Pairing, Review
from .relations import Grant, Relation
from .rendezvous import RETRYABLE, Rendezvous, Window, backoff, synchronized
from .signals import Signal, SignalSession
from .transport import Failure, Inbox, Receipt, Route, Session

if TYPE_CHECKING:
    from .control import ControlSession
    from .control_protocol import ControlCodec, Frame, Heartbeat
    from .recovery import Recovery


def __getattr__(name: str) -> object:
    """只有直连实验需要加载媒体依赖。

    :param name: 调用方请求的公开类型。
    """
    if name == "ControlSession":
        from .control import ControlSession

        return ControlSession
    if name == "Recovery":
        from .recovery import Recovery

        return Recovery
    if name in {"ControlCodec", "Frame", "Heartbeat"}:
        from . import control_protocol

        return getattr(control_protocol, name)
    raise AttributeError(name)


__all__ = [
    "RETRYABLE",
    "Account",
    "Applicant",
    "Confirmation",
    "ControlCodec",
    "ControlSession",
    "Failure",
    "FairQueue",
    "Frame",
    "Grant",
    "Heartbeat",
    "Identity",
    "Inbox",
    "Invitation",
    "Multiplex",
    "Negotiation",
    "Pairing",
    "PeerIdentity",
    "PublishPacer",
    "Receipt",
    "Recovery",
    "Relation",
    "Rendezvous",
    "Review",
    "Route",
    "Session",
    "Signal",
    "SignalSession",
    "Window",
    "backoff",
    "enroll",
    "generate",
    "invitation_link",
    "invitation_png",
    "parse_invitation",
    "read_invitation",
    "synchronized",
    "write_invitation",
]
