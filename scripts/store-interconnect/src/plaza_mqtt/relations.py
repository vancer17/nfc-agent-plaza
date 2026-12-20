"""M2 的离线身份清单与配对记录。单机受限目录内按锁串行提交，不存邀请口令或消息原文。"""

from __future__ import annotations

import fcntl
import json
import os
import re
import secrets
import time
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field, replace
from hashlib import sha256
from pathlib import Path

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PublicKey
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .credentials import read_file, write_file
from .enrollment import STATUS_CONTEXT, canonical, member_digest
from .identity import Identity, PeerIdentity

# 快照只用于本次离线试点。到期必须从受控发放端刷新。
_STATUS_SECONDS = 86400
MAX_GRANT = 7 * 86400
SKEW = 3


@dataclass(frozen=True, repr=False)
class Grant:
    """只允许来源节点向接收节点开放一个匿名资源的只读摘要。"""

    resource: str
    until: int
    action: str = "traffic.summary.read"
    version: int = 1

    def __post_init__(self) -> None:
        """拒绝任意操作名、路径、时间类型混淆和未知版本。"""
        if (
            not isinstance(self.resource, str)
            or not re.fullmatch("[a-z0-9_-]{1,48}", self.resource)
            or self.action != "traffic.summary.read"
            or type(self.until) is not int
            or type(self.version) is not int
            or self.version != 1
        ):
            raise ValueError("共享范围错误")


@dataclass(frozen=True, repr=False)
class Relation:
    """同一份记录贯穿预留、待确认、激活与撤销。方向由来源节点唯一确定。"""

    invitation: str
    request_id: str
    tag: str
    owner: str
    certificate: str
    grant: Grant
    fingerprint: str
    deadline: int

    @property
    def reference(self) -> str:
        """双端相同的恢复编号，不携带原始路由或邀请凭据。"""
        return sha256(self.tag.encode()).hexdigest()[:16]


@dataclass(frozen=True, repr=False)
class _Entry:
    """只由本机配对事务维护的状态。"""

    relation: Relation
    phase: str
    local_proof: str
    challenge: str = ""


@dataclass(frozen=True)
class _Status:
    """签发端给出的短期有效身份摘要集合。"""

    serial: int
    members: frozenset[str]
    signed: bytes = field(repr=False)

    @classmethod
    def load(
        cls,
        path: Path,
        verifier: Ed25519PublicKey,
        broker: str,
        current: _Status | None = None,
    ) -> _Status:
        """先验证 Ed25519 签名和部署，再使用清单，无在线发证权限。

        :param path: 运营方送达的离线清单。
        :param verifier: 启动时独立固定的发证公钥。
        :param broker: 本地受信部署。
        :param current: 本账本固定信任根下已验签的版本，仅完全相同的字节可复用。
        """
        raw = read_file(path, limit=160000)
        if current is not None and raw == current.signed:
            return current
        try:
            verifier.verify(raw[:64], STATUS_CONTEXT + raw[64:])
        except InvalidSignature:
            raise ValueError("状态清单签名无效") from None
        data = json.loads(raw[64:])
        if data["broker"] != broker or type(data["serial"]) is not int:
            raise ValueError("清单部署或序号错误")
        return cls(data["serial"], frozenset(data["members"]), raw)

    def fresh(self) -> None:
        """仅允许当前时间内有效的签名清单推进本机序号。"""
        age = time.time() - self.serial / 1_000_000_000
        if not -SKEW <= age < _STATUS_SECONDS:
            raise ValueError("清单时效错误")

    def check(self, peer: PeerIdentity) -> None:
        """对本机与对端执行相同版本、撤销和时效检查。

        :param peer: 已通过签发验签的设备。
        """
        self.fresh()
        digest = member_digest(
            peer.node, peer.username, peer.sign, peer.box, peer.revision
        )
        if digest not in self.members:
            raise ValueError("当前身份不可用或清单过期")


class Relations:
    """私有、单机的实验账本，使用独立密钥认证快照并原子替换。"""

    def __init__(
        self,
        root: Path,
        identity: Identity,
        pin: Path,
        status: Path,
        *,
        persistent: bool = False,
    ) -> None:
        """绑定签发根、本机身份和离线状态清单。

        :param root: 每个节点独占的 0700 状态目录。
        :param identity: 本机已激活的签名身份。
        :param pin: 受信签发公钥路径。
        :param status: 当前有效身份清单路径。
        :param persistent: 产品关系在授权到期后仅用于身份核验，业务权限由来源端另行检查。
        """
        root.mkdir(mode=0o700, exist_ok=True)
        self._root = root
        self._persistent = persistent
        self._identity = identity
        self._verifier = Ed25519PublicKey.from_public_bytes(read_file(pin))
        self._status_file = status
        self._status = _Status.load(status, self._verifier, identity.peer.broker)
        self._local_proof = sha256(identity.peer.certificate.encode()).hexdigest()
        # 只复用最近一次已认证内容的解析结果。文件、锁、密钥、时效与撤权每次重查。
        self._snapshot: tuple[bytes, int, dict[str, _Entry]] | None = None
        self._proofs: dict[str, PeerIdentity] = {}
        # 清单已签名且有效时，即使它撤销了本机，也必须先持久化防回退序号。
        with self._locked(refresh=True):
            pass
        self._status.check(identity.peer)

    @property
    def valid_until_ms(self) -> int:
        """返回当前签名清单的最晚使用时间，不向浏览器传递纳秒序号。"""
        return self._status.serial // 1_000_000 + _STATUS_SECONDS * 1000

    def refresh(self) -> None:
        """持续恢复时核验新签名清单，仍只接受初始信任根和不回退的版本。"""
        latest = _Status.load(
            self._status_file, self._verifier, self._identity.peer.broker, self._status
        )
        if latest != self._status:
            latest.fresh()
            if latest.serial <= self._status.serial:
                raise ValueError("不能回退或替换同版本状态清单")
            self._status = latest
            # 与首次载入一致，即使新版本停用本机，也须先推进本地防回退序号。
            with self._locked(refresh=True):
                pass
        self._status.check(self._identity.peer)

    def _read(self, key: AESGCM, path: Path) -> tuple[int, dict[str, _Entry]]:
        """拒绝旧清单、本地密文损坏及跨设备拷贝。

        :param key: 仅本机使用的状态密钥。
        :param path: 已存在的账本。
        """
        raw = read_file(path, private=True, limit=4 << 20)
        try:
            plain = key.decrypt(raw[:12], raw[12:], self._identity.peer.node.encode())
        except InvalidTag:
            raise ValueError("配对状态完整性错误") from None
        if self._snapshot is not None and plain == self._snapshot[0]:
            _, serial, saved = self._snapshot
            if self._status.serial < serial:
                raise ValueError("拒绝回退签发状态")
            return serial, saved.copy()
        state = json.loads(plain)
        if self._status.serial < state["serial"]:
            raise ValueError("拒绝回退签发状态")
        entries = {}
        for invitation, row in state["entries"].items():
            details = row["relation"]
            details["grant"] = Grant(**details["grant"])
            entries[invitation] = _Entry(
                Relation(**details), row["phase"], row["local_proof"], row["challenge"]
            )
        self._snapshot = (plain, state["serial"], entries.copy())
        self._proofs.clear()
        return state["serial"], entries

    @contextmanager
    def _locked(self, *, refresh: bool = False) -> Iterator[dict[str, _Entry]]:
        """目录锁覆盖读取、比较与落盘，发生异常时不提交部分变更。

        :param refresh: 导入已签名清单时先持久化序号，再检查本机是否被停用。
        """
        fd = os.open(self._root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            info = os.fstat(fd)
            if info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise PermissionError("配对目录权限错误")
            fcntl.flock(fd, fcntl.LOCK_EX)
            if refresh:
                self._status.fresh()
            else:
                self._status.check(self._identity.peer)
            secret = self._root / "pairs.key"
            path = self._root / "pairs.bin"
            if secret.exists() != path.exists():
                raise ValueError("本机配对状态不完整")
            if not secret.exists():
                write_file(secret, AESGCM.generate_key(bit_length=256))
            cipher = AESGCM(read_file(secret, private=True))
            serial, entries = self._read(cipher, path) if path.exists() else (0, {})
            before = entries.copy()
            now = int(time.time())
            if not self._persistent:
                entries = {
                    k: v for k, v in entries.items() if v.relation.grant.until > now
                }
            yield entries
            if before != entries or serial != self._status.serial:
                payload = canonical(
                    {
                        "serial": self._status.serial,
                        "entries": {k: asdict(v) for k, v in entries.items()},
                    }
                )
                if len(payload) > (4 << 20) - 28:
                    raise ValueError("配对状态容量不足")
                nonce = secrets.token_bytes(12)
                data = nonce + cipher.encrypt(
                    nonce, payload, self._identity.peer.node.encode()
                )
                write_file(path, data, replace=True)
        finally:
            os.close(fd)

    def check_peer(self, peer: PeerIdentity) -> None:
        """检查可信对端及本地清单版本，禁止自配对和跨部署。

        :param peer: 从签名或持久化记录恢复的对端。
        """
        self._status.check(peer)
        if (
            peer.node == self._identity.peer.node
            or peer.broker != self._identity.peer.broker
        ):
            raise ValueError("非法配对目标")
        with self._locked():
            pass

    def ensure_unused(self, tag: str) -> None:
        """本机已持久化的邀请一律不可重新发起。

        :param tag: 带外邀请码中的公开标签。
        """
        with self._locked() as entries:
            if tag in entries:
                raise ValueError("该邀请已使用")

    def reserve(self, relation: Relation) -> None:
        """A 锁定唯一候选，B 写入待确认关系。任何一方都尚未允许业务。

        :param relation: 管理员已确认的唯一配对尝试。
        """
        peer = self._identity.verify_peer(relation.certificate)
        self.check_peer(peer)
        local = self._identity.peer.node
        if relation.owner not in (local, peer.node):
            raise ValueError("来源不匹配")
        with self._locked() as entries:
            if relation.invitation in entries or any(
                e.relation.tag == relation.tag for e in entries.values()
            ):
                raise ValueError("邀请已经被占用")
            if time.time() >= min(relation.deadline, relation.grant.until):
                raise ValueError("配对已过期")
            entries[relation.invitation] = _Entry(
                relation,
                "reserved" if local == relation.owner else "pending",
                self._local_proof,
            )

    def challenge(self, relation: Relation, nonce: str) -> None:
        """新挑战持久化后，旧进程或旧回执不得完成激活。

        :param relation: 已有的接收端待确认记录。
        :param nonce: 本次随机挑战。
        """
        with self._locked() as entries:
            row = entries.get(relation.invitation)
            if (
                not row
                or row.phase != "pending"
                or row.relation != relation
                or row.local_proof != self._local_proof
            ):
                raise ValueError("不存在待确认的关系")
            entries[relation.invitation] = replace(row, challenge=nonce)

    def activate(self, relation: Relation, challenge: str = "") -> None:
        """只提交精确匹配的确认，不重新激活已撤销关系或过期预留。

        :param relation: 双方确认过的关系。
        :param challenge: 接收端当前有效的最终挑战，来源端无此字段。
        """
        with self._locked() as entries:
            row = entries.get(relation.invitation)
            expected = (
                "reserved" if relation.owner == self._identity.peer.node else "pending"
            )
            if (
                not row
                or row.relation != relation
                or row.phase != expected
                or row.local_proof != self._local_proof
                or row.challenge != challenge
                or (expected == "pending" and not challenge)
                or (expected == "reserved" and time.time() >= relation.deadline)
            ):
                raise ValueError("无法确认配对")
            self._status.check(self._identity.verify_peer(relation.certificate))
            entries[relation.invitation] = replace(row, phase="active", challenge="")

    def get(self, tag: str, *, pending: bool = False) -> Relation:
        """只公开指定阶段的已核验关系，待确认记录专用于状态恢复。

        :param tag: 新关系随机路由。
        :param pending: 仅在恢复 B 的最终确认时使用。
        """
        phase = "pending" if pending else "active"
        with self._locked() as entries:
            for entry in entries.values():
                if (
                    entry.local_proof == self._local_proof
                    and entry.phase == phase
                    and entry.relation.tag == tag
                ):
                    proof = entry.relation.certificate
                    if proof not in self._proofs:
                        self._proofs[proof] = self._identity.verify_peer(proof)
                    self._status.check(self._proofs[proof])
                    return entry.relation
        raise ValueError("没有有效关系")

    def find(self, reference: str, *, source: bool | None = None) -> Relation:
        """仅允许按明确的恢复编号使用本端现有关系。

        :param reference: 交互端展示的恢复编号。
        :param source: 恢复时指定来源端或接收端，省略时只查询已生效关系。
        """
        with self._locked() as entries:
            found = [
                item.relation
                for item in entries.values()
                if item.relation.reference == reference
            ]
        if len(found) != 1 or (
            source is not None
            and (found[0].owner == self._identity.peer.node) != source
        ):
            raise ValueError("没有可恢复的配对")
        return self.get(found[0].tag, pending=source is False)

    def revoke(self, tag: str) -> None:
        """将指定本地关系标为终态，保留已消费邀请直到共享到期。

        :param tag: 关系随机路由。
        """
        with self._locked() as entries:
            for key, row in entries.items():
                if row.relation.tag == tag:
                    entries[key] = replace(row, phase="revoked")
                    return
        raise ValueError("未找到关系")
