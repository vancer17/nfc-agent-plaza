"""M1 离线设备激活。受控发放端持有加密台账，商户只收取绑定本机的激活文件。

仅用于单机 Linux 本地文件系统。调用者先在受信渠道核对安装申请和签发公钥。
这里不连接 Broker，不更改云端账户，不承担业务授权或对端配对。
"""

import argparse
import csv
import fcntl
import json
import os
import re
import secrets
import sys
import time
from dataclasses import asdict, dataclass
from hashlib import sha256
from pathlib import Path

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives import hpke
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from cryptography.hazmat.primitives.ciphers.aead import AESGCM

from .credentials import accounts, beijing_time, read_file, write_file

_SUITE = hpke.Suite(hpke.KEM.X25519, hpke.KDF.HKDF_SHA256, hpke.AEAD.AES_256_GCM)
_REQUEST = b"plaza/request/v1\0"
IDENTITY_CONTEXT = b"plaza/identity/v1\0"
_ACTIVATION = b"plaza/activation/v1\0"
STATUS_CONTEXT = b"plaza/status/v1\0"
_VAULT = b"plaza/vault/v1\0"


def canonical(value: object) -> bytes:
    """对固定字段、只含整数和字符串的记录生成签名输入。

    :param value: 本地定义的可序列化数据。
    """
    return json.dumps(value, separators=(",", ":"), sort_keys=True).encode("ascii")


@dataclass(frozen=True)
class _Request:
    """由设备签名的公开安装声明，字段均不可由发放端改写。"""

    broker: str
    install: str
    sign: str
    box: str

    @classmethod
    def load(cls, path: Path) -> "_Request":
        """核实安装申请的签名、公钥与随机数。

        :param path: 运营方已核实归属的设备申请。
        """
        record = json.loads(read_file(path))
        signature = bytes.fromhex(record.pop("signature"))
        request = cls(**record)
        if not all(
            re.fullmatch("[0-9a-f]{64}", value)
            for value in (request.sign, request.box, request.install)
        ):
            raise ValueError("申请格式错误")
        public = Ed25519PublicKey.from_public_bytes(bytes.fromhex(request.sign))
        public.verify(signature, _REQUEST + canonical(record))
        return request


@dataclass
class _Slot:
    """绑定后不回收。只保存激活密文和历史口令摘要，停用时销毁可重发的密文。"""

    request: _Request
    username: str
    node: str
    history: list[str]
    artifact: str = ""
    revoked: str = ""


@dataclass
class _Ledger:
    """单个受控发放服务的独占台账，使用加密快照整体提交。"""

    broker: str
    available: list[list[str]]
    issued: dict[str, _Slot]

    @classmethod
    def load(cls, root: Path, cipher: AESGCM) -> "_Ledger":
        """在排他锁下验证并恢复已分配的快照。

        :param root: 受限发放目录。
        :param cipher: 本机独立的台账密钥。
        """
        data = read_file(root / "pool.bin", private=True, limit=16 << 20)
        state = json.loads(cipher.decrypt(data[:12], data[12:], _VAULT))
        slots = {}
        for key, row in state["issued"].items():
            slots[key] = _Slot(request=_Request(**row.pop("request")), **row)
        return cls(state["broker"], state["available"], slots)

    def save(self, root: Path, cipher: AESGCM) -> None:
        """原子替换台账，调用者只能在提交成功后导出激活文件。

        :param root: 受限发放目录。
        :param cipher: 本机独立的台账密钥。
        """
        nonce = secrets.token_bytes(12)
        data = nonce + cipher.encrypt(nonce, canonical(asdict(self)), _VAULT)
        if len(data) > 16 << 20:
            raise ValueError("台账容量不足")
        write_file(root / "pool.bin", data, replace=True)

    def assign(
        self,
        request: _Request,
        issuer: Ed25519PrivateKey,
        action: str,
        csv_path: Path | None,
    ) -> bytes:
        """绑定、幂等重发、轮换或停用已核实的单个设备。

        :param request: 已验证的安装申请。
        :param issuer: 运营方签名密钥。
        :param action: 用户显式选择的操作。
        :param csv_path: 轮换时仅含目标账户新口令的文件。
        :return: 可向该设备导出的密文，停用时为空。
        """
        slot = self.issued.get(request.install)
        if request.broker != self.broker or (slot and slot.request != request):
            raise ValueError("部署或安装请求不一致")
        if action == "revoke":
            if not slot:
                raise ValueError("未分配")
            slot.revoked = slot.revoked or beijing_time()
            slot.artifact = ""
            return b""
        if slot and slot.revoked:
            raise ValueError("已停用")
        if action == "rotate":
            if slot is None or csv_path is None:
                raise ValueError("未分配")
            change = accounts(csv_path)
            if set(change) != {slot.username}:
                raise ValueError("轮换目标不匹配")
            password = change[slot.username]
            if any(password == value for _, value in self.available):
                raise ValueError("占用其他账户密码")
        elif slot:
            return bytes.fromhex(slot.artifact)
        else:
            if any(
                row.request.sign == request.sign or row.request.box == request.box
                for row in self.issued.values()
            ):
                raise ValueError("设备密钥已使用")
            if not self.available:
                raise ValueError("无可用账户")
            username, password = self.available.pop(0)
            slot = _Slot(request, username, secrets.token_hex(16), [])
            self.issued[request.install] = slot

        digest = sha256(password.encode("ascii")).hexdigest()
        if slot.history and digest == slot.history[-1]:
            return bytes.fromhex(slot.artifact)
        if any(digest in row.history for row in self.issued.values()):
            raise ValueError("历史口令不可重用")
        slot.history.append(digest)
        identity = {
            **asdict(request),
            "node": slot.node,
            "username": slot.username,
            "keyVersion": 1,
            "revision": len(slot.history),
            "issued": beijing_time(),
        }
        signed = issuer.sign(IDENTITY_CONTEXT + canonical(identity))
        content = canonical(
            {"identity": identity, "signature": signed.hex(), "password": password}
        )
        target = X25519PublicKey.from_public_bytes(bytes.fromhex(request.box))
        encrypted = _SUITE.encrypt(content, target, _ACTIVATION)
        artifact = issuer.sign(_ACTIVATION + encrypted) + encrypted
        slot.artifact = artifact.hex()
        return artifact


def member_digest(node: str, username: str, sign: str, box: str, revision: int) -> str:
    """绑定一份当前身份，不向其他设备分发账户、密钥列表或明文安装信息。

    :param node: 发证方分配的节点标识。
    :param username: 签发绑定的 MQTT 账号。
    :param sign: 设备签名公钥。
    :param box: 设备加密公钥。
    :param revision: 当前启用的签发版本。
    :return: 纳入状态清单的唯一身份摘要。
    """
    return sha256(canonical([node, username, sign, box, revision])).hexdigest()


def _export_status(state: _Ledger, issuer: Ed25519PrivateKey, path: Path) -> None:
    """仅向受控运维端输出当前有效身份的离线签名清单。

    :param state: 在独占锁内读取的权威台账。
    :param issuer: 已与发证公钥核对的私钥。
    :param path: 本次导出的新文件。
    """
    members = sorted(
        member_digest(
            row.node, row.username, row.request.sign, row.request.box, len(row.history)
        )
        for row in state.issued.values()
        if not row.revoked
    )
    payload = canonical(
        {"broker": state.broker, "serial": time.time_ns(), "members": members}
    )
    write_file(path, issuer.sign(STATUS_CONTEXT + payload) + payload)


def _operate(args: argparse.Namespace) -> None:
    """在目录级锁内执行离线发证，禁止覆盖当前目录已有的台账。

    :param args: 已解析的运营方命令。
    """
    root = args.root
    if (root / "device.key").exists():
        raise PermissionError("不能使用设备目录发证")
    key_path = root / "issuer.key"
    if args.action == "init":
        if (root / "pool.bin").exists():
            raise FileExistsError("禁止覆盖台账")
        ledger = _Ledger(
            args.broker, [list(entry) for entry in accounts(args.csv).items()], {}
        )
        issuer = Ed25519PrivateKey.generate()
        key = AESGCM.generate_key(bit_length=256)
        write_file(key_path, issuer.private_bytes_raw() + key)
        write_file(root / "issuer.pub", issuer.public_key().public_bytes_raw())
        ledger.save(root, AESGCM(key))
        return
    keys = read_file(key_path, private=True)
    issuer = Ed25519PrivateKey.from_private_bytes(keys[:32])
    if issuer.public_key().public_bytes_raw() != read_file(root / "issuer.pub"):
        raise ValueError("签发方密钥不符")
    cipher = AESGCM(keys[32:])
    state = _Ledger.load(root, cipher)
    if args.action == "status":
        _export_status(state, issuer, args.output)
        return
    artifact = state.assign(
        _Request.load(args.request), issuer, args.action, getattr(args, "csv", None)
    )
    state.save(root, cipher)
    if artifact:
        write_file(args.output, artifact)


def _device(args: argparse.Namespace) -> None:
    """生成持钥证明，或以设备私钥解封并固定受信身份及递增版本。

    :param args: 已解析的设备端命令。
    """
    root = args.root
    if (root / "issuer.key").exists() or (root / "pool.bin").exists():
        raise PermissionError("不能使用发证目录激活设备")
    key_path = root / "device.key"
    if args.action == "request" and not key_path.exists():
        signing = Ed25519PrivateKey.generate()
        box = X25519PrivateKey.generate()
        data = (
            signing.private_bytes_raw()
            + box.private_bytes_raw()
            + secrets.token_bytes(32)
        )
        write_file(key_path, data)
    data = read_file(key_path, private=True)
    if len(data) != 96:
        raise ValueError("设备密钥损坏")
    signing = Ed25519PrivateKey.from_private_bytes(data[:32])
    box = X25519PrivateKey.from_private_bytes(data[32:64])
    path = root / "request.json"
    broker = args.broker if args.action == "request" else _Request.load(path).broker
    request = _Request(
        broker,
        data[64:].hex(),
        signing.public_key().public_bytes_raw().hex(),
        box.public_key().public_bytes_raw().hex(),
    )
    if args.action == "request":
        fields = asdict(request)
        signature = signing.sign(_REQUEST + canonical(fields))
        write_file(path, canonical({**fields, "signature": signature.hex()}))
        return

    pin = read_file(args.issuer)
    issuer = Ed25519PublicKey.from_public_bytes(pin)
    artifact = read_file(args.activation)
    issuer.verify(artifact[:64], _ACTIVATION + artifact[64:])
    package = json.loads(_SUITE.decrypt(artifact[64:], box, _ACTIVATION))
    password = package.pop("password")
    identity = package["identity"]
    issuer.verify(
        bytes.fromhex(package["signature"]), IDENTITY_CONTEXT + canonical(identity)
    )
    if not asdict(request).items() <= identity.items():
        raise ValueError("安装绑定不匹配")

    certificate = root / "identity.json"
    if certificate.exists():
        previous = json.loads(read_file(certificate, private=True))
        old = previous["identity"]
        if (
            previous["issuer"] != pin.hex()
            or identity["node"] != old["node"]
            or identity["username"] != old["username"]
            or identity["revision"] < old["revision"]
            or (identity["revision"] == old["revision"] and identity != old)
        ):
            raise ValueError("签发方或授权版本异常")
    # 先持久化防回退版本。中断后重导同一文件可补齐本机账户。
    write_file(certificate, canonical({**package, "issuer": pin.hex()}), replace=True)
    account = {"username": identity["username"], "password": password}
    write_file(root / "account.json", canonical(account), replace=True)


def enroll(argv: list[str]) -> int:
    """执行一次本地离线命令，不打印密钥、用户名、路径或输入内容。

    :param argv: 从上级入口转交的命令和文件路径。
    :return: 成功为 0，拒绝或输入输出错误为 1。
    """
    parser = argparse.ArgumentParser(description="M1 离线设备激活")
    commands = parser.add_subparsers(dest="action", required=True)
    for action, fields in {
        "init": ("csv", "broker"),
        "status": ("output",),
        "request": ("broker",),
        "issue": ("request", "output"),
        "rotate": ("request", "csv", "output"),
        "revoke": ("request",),
        "activate": ("issuer", "activation"),
    }.items():
        cmd = commands.add_parser(action)
        cmd.add_argument("root", type=Path)
        for name in fields:
            cmd.add_argument(name, type=str if name == "broker" else Path)
    args = parser.parse_args(argv)
    try:
        if args.action in ("init", "request"):
            if not re.fullmatch("[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]", args.broker):
                raise ValueError("部署名称无效")
            args.root.mkdir(mode=0o700, exist_ok=True)
        fd = os.open(args.root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            meta = os.fstat(fd)
            if meta.st_uid != os.getuid() or meta.st_mode & 0o077:
                raise PermissionError("目录权限不安全")
            fcntl.flock(fd, fcntl.LOCK_EX)
            if args.action in ("request", "activate"):
                _device(args)
            else:
                _operate(args)
        finally:
            os.close(fd)
    except (
        OSError,
        InvalidSignature,
        InvalidTag,
        ValueError,
        TypeError,
        KeyError,
        AttributeError,
        RecursionError,
        csv.Error,
    ) as exc:
        print(beijing_time(), args.action, "拒绝", type(exc).__name__, file=sys.stderr)
        return 1
    print(beijing_time(), args.action, "完成")
    return 0
