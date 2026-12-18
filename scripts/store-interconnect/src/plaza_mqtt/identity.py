"""M2 与 M3 仅信任安装时固定的 M1 签发方。邀请签名与 MQTT 信令分域，后者先签名再加密。

本层核验签发证明、密钥持有和收件人。载荷中的有效期、主题、重放及授权由配对状态机检查。
"""

from __future__ import annotations

import json
import re
from dataclasses import dataclass
from datetime import datetime, timedelta
from hashlib import sha256
from pathlib import Path
from typing import NoReturn, Self

from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from joserfc import jwe, jws
from joserfc.errors import JoseError
from joserfc.jwk import OKPKey
from joserfc.util import urlsafe_b64decode, urlsafe_b64encode

from .credentials import read_file
from .enrollment import IDENTITY_CONTEXT, canonical

MAX_SIGNAL_BYTES = 16 * 1024
MAX_SDP_BYTES = 64 * 1024
_INVITE = "plaza-invitation-v1+jws"
_SIGNAL = "plaza-signal-v1+jws"
_ENCRYPTION = {"alg": "ECDH-ES", "enc": "A256GCM", "cty": "JWS"}
_JWE_ALGS = ("ECDH-ES", "A256GCM")
_INVALID = (
    ValueError,
    TypeError,
    RecursionError,
    JoseError,
    InvalidSignature,
    InvalidTag,
)


def _unique(items: list[tuple[str, object]]) -> dict[str, object]:
    """拒绝任意层重复键，避免解析方对同一签名给出不同解释。

    :param items: JSON 对象中保留顺序和重复项的键值对。
    """
    result = dict(items)
    if len(result) != len(items):
        raise ValueError("字段重复")
    return result


def _invalid_number(_: str) -> NoReturn:
    """配对协议只接受整数，拒绝浮点数和非有限值。"""
    raise ValueError("数字格式错误")


def _object(raw: bytes) -> dict[str, object]:
    """按 UTF-8 严格解析对象，限制解析异常不能越过协议边界。

    :param raw: 已经限长的 JSON 字节。
    """
    result: object = json.loads(
        raw.decode("utf-8"),
        object_pairs_hook=_unique,
        parse_float=_invalid_number,
        parse_constant=_invalid_number,
    )
    if not isinstance(result, dict):
        raise TypeError("不是对象")
    return result


def _text(value: object, pattern: str) -> str:
    """检查固定格式的公钥、版本关联字段或用户名。

    :param value: 不受信任的输入。
    :param pattern: 完整字段匹配表达式。
    """
    if not isinstance(value, str) or not re.fullmatch(pattern, value):
        raise ValueError("证明字段无效")
    return value


@dataclass(frozen=True, repr=False)
class PeerIdentity:
    """经本机签发根验证的公开身份。证书使用唯一的规范文本，供配对记录固定。"""

    node: str
    username: str
    broker: str
    install: str
    sign: str
    box: str
    revision: int
    key_version: int
    certificate: str

    @property
    def _audience(self) -> str:
        """收件人绑定整份证明，密钥或凭据代次更新后旧信令失效。"""
        return sha256(self.certificate.encode("ascii")).hexdigest()


def _verify_proof(pin: Ed25519PublicKey, broker: str, certificate: str) -> PeerIdentity:
    """按 M1 签发输入验签，禁止使用消息内声明的根证书。

    :param pin: 设备固定的签发公钥。
    :param broker: 本地部署标识。
    :param certificate: 规范化的公开签发证明。
    """
    if not isinstance(certificate, str) or len(certificate) > 1024:
        raise ValueError("证明超限")
    raw = certificate.encode("ascii")
    proof = _object(raw)
    if set(proof) != {"identity", "signature"} or canonical(proof) != raw:
        raise ValueError("证明编码错误")
    fields = proof["identity"]
    if not isinstance(fields, dict) or set(fields) != {
        "node",
        "username",
        "broker",
        "install",
        "sign",
        "box",
        "revision",
        "keyVersion",
        "issued",
    }:
        raise ValueError("证明结构错误")
    signature = bytes.fromhex(_text(proof["signature"], "[0-9a-f]{128}"))
    pin.verify(signature, IDENTITY_CONTEXT + canonical(fields))
    revision = fields["revision"]
    key_version = fields["keyVersion"]
    if (
        fields["broker"] != broker
        or type(revision) is not int
        or revision < 1
        or type(key_version) is not int
        or key_version != 1
        or not isinstance(fields["issued"], str)
        or datetime.fromisoformat(fields["issued"]).utcoffset() != timedelta(hours=8)
    ):
        raise ValueError("证明部署、时间或版本错误")
    return PeerIdentity(
        _text(fields["node"], "[0-9a-f]{32}"),
        _text(fields["username"], "[a-z0-9]{20,26}"),
        broker,
        _text(fields["install"], "[0-9a-f]{64}"),
        _text(fields["sign"], "[0-9a-f]{64}"),
        _text(fields["box"], "[0-9a-f]{64}"),
        revision,
        key_version,
        certificate,
    )


def _decode(segment: bytes) -> bytes:
    """拒绝尾部非零补位等同一字节串的多种拼写，确保邀请摘要唯一。

    :param segment: JOSE 的无填充 Base64URL 片段。
    """
    decoded = urlsafe_b64decode(segment)
    if urlsafe_b64encode(decoded) != segment:
        raise ValueError("非规范编码")
    return decoded


def _check_envelope(data: bytes, limit: int) -> None:
    """JOSE 解密前只允许紧凑格式、指定算法与临时 X25519 公钥，拒绝压缩及外部引用。

    :param data: 原始 JWE 字节。
    :param limit: 调用端按当前协商阶段选择的密文上限。
    """
    if not isinstance(data, bytes) or len(data) > limit:
        raise ValueError("信令超限")
    encoded, encrypted_key, iv, ciphertext, tag = data.split(b".")
    if (
        encrypted_key
        or len(iv) != 16
        or not ciphertext
        or len(tag) != 22
        or len(encoded) > 1024
    ):
        raise ValueError("信令分段错误")
    header = _object(_decode(encoded))
    for segment in (iv, ciphertext, tag):
        _decode(segment)
    epk = header.pop("epk", None)
    if (
        header != _ENCRYPTION
        or not isinstance(epk, dict)
        or set(epk) != {"kty", "crv", "x"}
        or epk["kty"] != "OKP"
        or epk["crv"] != "X25519"
        or not isinstance(epk["x"], str)
        or len(_decode(epk["x"].encode("ascii"))) != 32
    ):
        raise ValueError("加密头不受信任")


@dataclass(frozen=True, repr=False)
class Identity:
    """单台已激活的节点，身份从本地证明和私钥单向恢复，运行时不加载 MQTT 密码。"""

    peer: PeerIdentity
    _pin: Ed25519PublicKey
    _signing: OKPKey
    _box: OKPKey

    @classmethod
    def load(cls, root: Path, issuer: Path, broker: str) -> Self:
        """验证签发根、安装随机数、部署和两把本机私钥与签发证明的一致性。

        :param root: 本机 M1 激活目录。
        :param issuer: 通过可信渠道取得的固定签发公钥文件。
        :param broker: 本机独立指定的受信部署。
        """
        try:
            pin = read_file(issuer, limit=32)
            issuer_key = Ed25519PublicKey.from_public_bytes(pin)
            record = _object(
                read_file(root / "identity.json", private=True, limit=2048)
            )
            if record.pop("issuer", None) != pin.hex():
                raise ValueError("签发方不匹配")
            peer = _verify_proof(issuer_key, broker, canonical(record).decode("ascii"))
            keys = read_file(root / "device.key", private=True, limit=96)
            signing = Ed25519PrivateKey.from_private_bytes(keys[:32])
            box = X25519PrivateKey.from_private_bytes(keys[32:64])
            if (
                keys[64:].hex() != peer.install
                or signing.public_key().public_bytes_raw().hex() != peer.sign
                or box.public_key().public_bytes_raw().hex() != peer.box
            ):
                raise ValueError("本机密钥或安装标识不匹配")
            return cls(
                peer, issuer_key, OKPKey.import_key(signing), OKPKey.import_key(box)
            )
        except _INVALID:
            raise ValueError("本机身份校验失败") from None

    def verify_peer(self, certificate: str) -> PeerIdentity:
        """校验公开证明，调用方仍需与当前配对记录比对。

        :param certificate: 不包含签发方根或口令的公开证明。
        """
        try:
            return _verify_proof(self._pin, self.peer.broker, certificate)
        except _INVALID:
            raise ValueError("对端身份证明无效") from None

    def _signed(self, payload: dict[str, object], audience: str) -> str:
        """签名绑定发件证明和信令收件人。邀请没有指定收件人。

        :param payload: 应用层数据。
        :param audience: 目标证明摘要，空字符串仅用于邀请。
        """
        body = canonical(
            {"certificate": self.peer.certificate, "aud": audience, "payload": payload}
        )
        limit = MAX_SDP_BYTES if audience else MAX_SIGNAL_BYTES
        if len(body) > limit or not isinstance(_object(body)["payload"], dict):
            raise ValueError("载荷无效")
        token = jws.serialize_compact(
            {"alg": "Ed25519", "typ": _SIGNAL if audience else _INVITE},
            body,
            self._signing,
            algorithms=["Ed25519"],
        )
        if len(token) > limit:
            raise ValueError("签名超限")
        return token

    def _verified(
        self, token: str, audience: str
    ) -> tuple[PeerIdentity, dict[str, object]]:
        """只用经受信根验证的发送者公钥验签，验签完成前不交付任何业务数据。

        :param token: 完整紧凑 JWS。
        :param audience: 预期收件人证明摘要，空字符串仅用于邀请。
        """
        limit = MAX_SDP_BYTES if audience else MAX_SIGNAL_BYTES
        if not isinstance(token, str) or len(token) > limit:
            raise ValueError("签名格式错误")
        header, body, signature = token.encode("ascii").split(b".")
        if (
            len(header) > 512
            or len(signature) != 86
            or _object(_decode(header))
            != {
                "alg": "Ed25519",
                "typ": _SIGNAL if audience else _INVITE,
            }
        ):
            raise ValueError("签名头不受信任")
        _decode(signature)
        obj = _object(_decode(body))
        if (
            set(obj) != {"certificate", "aud", "payload"}
            or obj["aud"] != audience
            or not isinstance(obj["certificate"], str)
            or not isinstance(obj["payload"], dict)
        ):
            raise ValueError("发送者或目标错误")
        peer = self.verify_peer(obj["certificate"])
        key = OKPKey.import_key(
            Ed25519PublicKey.from_public_bytes(bytes.fromhex(peer.sign))
        )
        jws.deserialize_compact(token, key, algorithms=["Ed25519"])
        return peer, obj["payload"]

    def sign(self, payload: dict[str, object]) -> str:
        """为本地邀请生成可通过带外渠道传递的签名文本。

        :param payload: 仅用于邀请的数据。
        """
        try:
            return self._signed(payload, "")
        except _INVALID:
            raise ValueError("邀请签名失败") from None

    def verify(self, token: str) -> tuple[PeerIdentity, dict[str, object]]:
        """校验邀请 JWS，返回邀请方和经验证的载荷。

        :param token: 从邀请链接读取的签名。
        """
        try:
            return self._verified(token, "")
        except _INVALID:
            raise ValueError("邀请签名无效") from None

    def seal(
        self, peer: PeerIdentity, payload: dict[str, object], *, sdp: bool = False
    ) -> bytes:
        """为确定的收件人签名并加密信令，输出有限长的紧凑 JWE。

        :param peer: 已验证的收件人证明。
        :param payload: 待发送的信令字段。
        :param sdp: 仅在完整协商描述阶段启用较高的密文上限。
        """
        try:
            if self.verify_peer(peer.certificate) != peer:
                raise ValueError("目标密钥被替换")
            key = OKPKey.import_key(
                X25519PublicKey.from_public_bytes(bytes.fromhex(peer.box))
            )
            encrypted = jwe.encrypt_compact(
                dict(_ENCRYPTION),
                self._signed(payload, peer._audience),
                key,
                algorithms=_JWE_ALGS,
            ).encode("ascii")
            if len(encrypted) > (MAX_SDP_BYTES if sdp else MAX_SIGNAL_BYTES):
                raise ValueError("信令超限")
            return encrypted
        except _INVALID:
            raise ValueError("信令加密失败") from None

    def open(
        self, data: bytes, *, sdp: bool = False
    ) -> tuple[PeerIdentity, dict[str, object]]:
        """验证密文、签名和收件人，失败时隐藏内部解密错误。

        :param data: 不受信任的原始信令。
        :param sdp: 仅在等待协商描述时允许完整 SDP 的密文上限。
        :return: 经签发根验证的实际发送者与签名载荷。
        """
        try:
            _check_envelope(data, MAX_SDP_BYTES if sdp else MAX_SIGNAL_BYTES)
            plaintext = jwe.decrypt_compact(
                data, self._box, algorithms=_JWE_ALGS
            ).plaintext
            if not plaintext:
                raise ValueError("信令为空")
            return self._verified(plaintext.decode("ascii"), self.peer._audience)
        except _INVALID:
            raise ValueError("信令验证失败") from None
