"""安装时固定的身份、告知及授权范围。外部邀请不能指定代理、信任根或数据库。"""

from __future__ import annotations

import hashlib
import json
import os
import stat
import time
from dataclasses import dataclass
from pathlib import Path

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from plaza_mqtt import Pairing, PeerIdentity, Route

type Message = dict[str, object]
DOMAIN = b"plaza/approved-pair/1\x00"


class Refused(Exception):
    """可以跨本机接口传递的固定错误码。"""


def now() -> int:
    """使用 Unix 毫秒表示跨端业务时间，超时另用单调时钟。"""
    return time.time_ns() // 1_000_000


def digest(text: str) -> str:
    """计算固定字段或单份证书的稳定摘要。

    :param text: UTF-8 原文。
    """
    return hashlib.sha256(text.encode()).hexdigest()


def notice() -> tuple[str, str]:
    """从前后端共用的告知正文计算版本和摘要，正文更改即要求确认。"""
    path = Path(__file__).resolve().parents[4] / "src/domain/federation-notice.json"
    try:
        raw = json.loads(path.read_text(encoding="utf8"))
    except (OSError, ValueError, RecursionError):
        raise Refused("unconfigured") from None
    if (
        not isinstance(raw, dict)
        or not isinstance(raw.get("version"), str)
        or not raw["version"].strip()
        or not isinstance(raw.get("paragraphs"), list)
        or not raw["paragraphs"]
        or any(not isinstance(p, str) or not p.strip() for p in raw["paragraphs"])
    ):
        raise Refused("unconfigured")
    return raw["version"], digest("\n".join(raw["paragraphs"]))


@dataclass(frozen=True)
class Settings:
    """启动时装配的受信路径。一个节点只服务一个本地经营主体。"""

    root: Path
    device: Path
    pin: Path
    status: Path
    membership: Path
    route: Route
    owner: str
    socket: Path
    web_uid: int
    traffic: Path | None = None
    traffic_uid: int | None = None
    stun: str | None = None

    def secure(self) -> None:
        """拒绝将身份与授权状态写入共享可写位置。"""
        self.root.mkdir(mode=0o700, exist_ok=True)
        meta = self.root.lstat()
        if (
            not self.owner
            or meta.st_uid != os.getuid()
            or meta.st_mode & 0o077
            or not stat.S_ISDIR(meta.st_mode)
        ):
            raise PermissionError("请选择本机独占的私有状态目录")
        if self.traffic and self.traffic_uid is None:
            raise ValueError("需要指定客流服务用户")

    @property
    def pairs(self) -> Path:
        """长期节点证明单独放置，不读取实验配对关系。"""
        return self.root / "trust"

    def pairing(self) -> Pairing:
        """身份清单和同主体证明都只在服务被请求启用后读取。"""
        return Pairing(
            self.device,
            self.pairs,
            self.pin,
            self.status,
            self.route.host,
            persistent=True,
        )


def member(peer: PeerIdentity, owner: str) -> str:
    """将本地归属及确切的安装证书绑定到同一主体清单。

    :param peer: M1 核验通过的节点证明。
    :param owner: 该端工作台的经营主体标识。
    """
    return digest(digest(peer.certificate) + "/" + digest(owner))


class Trust:
    """核对签发方限定的一对节点。旧清单、同名商家和跨主体申请均不能取得访问权。"""

    def __init__(self, cfg: Settings, pairing: Pairing) -> None:
        """固定本机签发根并装载首次状态。

        :param cfg: 本机受信配置。
        :param pairing: 复用已核验的配对身份。
        """
        self.cfg = cfg
        self.pairing = pairing
        self.key = Ed25519PublicKey.from_public_bytes(cfg.pin.read_bytes())
        self.remote = ""
        self.serial = 0
        self.deadline = 0
        self.refresh()

    def refresh(self) -> int:
        """每次新连接和数据交付都验证清单，返回同主体签发序号。"""
        expires = self.pairing.refresh()
        raw = self.cfg.membership.read_bytes()
        try:
            self.key.verify(raw[:64], DOMAIN + raw[64:])
            obj = json.loads(raw[64:])
            serial = obj["serial"]
            local = member(self.pairing.peer, self.cfg.owner)
            remote = obj["members"][local]
            if (
                type(serial) is not int
                or serial < self.serial
                or serial > now() + 3000
                or not isinstance(remote, str)
                or len(remote) != 64
                or (serial == self.serial and self.remote != remote)
            ):
                raise Refused("denied")
            self.remote = remote
            self.serial = serial
            self.deadline = expires
            return serial
        except (InvalidSignature, KeyError, TypeError, ValueError):
            raise Refused("denied") from None

    def check(self, peer: PeerIdentity) -> None:
        """R0 已检查证书和清单，本层再核对签发方授权的唯一对端。

        :param peer: 正在申请或准备交付的已认证节点。
        """
        if digest(peer.certificate) != self.remote:
            raise Refused("denied")
