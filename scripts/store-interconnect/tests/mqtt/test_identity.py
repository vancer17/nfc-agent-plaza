"""M2 仅使用临时生成的 M1 账户检查签发根、邀请和加密信令，不读开发机身份。"""

import io
import json
import tempfile
import unittest
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path

from cryptography.hazmat.primitives.asymmetric.ed25519 import (
    Ed25519PrivateKey,
    Ed25519PublicKey,
)
from cryptography.hazmat.primitives.asymmetric.x25519 import (
    X25519PrivateKey,
    X25519PublicKey,
)
from joserfc import jwe
from joserfc.jwk import OKPKey
from joserfc.util import urlsafe_b64decode, urlsafe_b64encode

from plaza_mqtt import Account, Identity, enroll, generate


class IdentityTests(unittest.TestCase):
    """在三个临时设备间检查密钥和协议边界，丢弃所有输入及私钥。"""

    def setUp(self) -> None:
        """初始化一份本机签发根与 A、B、C 三个激活快照。"""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.issuer = self.root / "issuer"
        self.pin = self.issuer / "issuer.pub"
        self.host = "trial.example.invalid"
        pool = self.root / "pool.csv"
        generate(pool)
        self._command("init", self.issuer, pool, self.host)
        for name in "ABC":
            device = self.root / name
            activation = device / "activation"
            self._command("request", device, self.host)
            self._command("issue", self.issuer, device / "request.json", activation)
            self._command("activate", device, self.pin, activation)
        self.a, self.b, self.c = [
            Identity.load(self.root / n, self.pin, self.host) for n in "ABC"
        ]

    def _command(self, *args: str | Path) -> None:
        """运行本轮受控发证子命令。

        :param args: 在临时目录内执行的操作及参数。
        """
        with redirect_stdout(io.StringIO()):
            self.assertEqual(enroll([str(arg) for arg in args]), 0)

    def test_trusted_signer_and_encrypted_destination(self) -> None:
        """相同载荷重复发送密文不同，收件人得到真实发件人及完整的中文内容。"""
        payload: dict[str, object] = {"id": 3, "scope": "门店客流"}
        invitation = self.a.sign(payload)
        self.assertEqual(self.b.verify(invitation), (self.a.peer, payload))
        encrypted = self.a.seal(self.b.peer, payload)
        self.assertNotIn(self.a.peer.username.encode(), encrypted)
        self.assertNotIn(self.a.peer.certificate.encode(), encrypted)
        self.assertNotEqual(encrypted, self.a.seal(self.b.peer, payload))
        self.assertEqual(self.b.open(encrypted), (self.a.peer, payload))
        with self.assertRaises(ValueError):
            self.c.open(encrypted)
        with self.assertRaises(ValueError):
            self.a.seal(replace(self.b.peer, box=self.c.peer.box), payload)
        self.assertNotIn(self.a.peer.username, repr(self.a.peer))

    def test_noncanonical_signature_and_tag(self) -> None:
        """即使篡改的尾部补位不改变字节内容，签名和认证标签也只能有一种表示。"""
        alphabet = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
        signed = self.a.sign({"n": 1}).encode()
        encrypted = self.a.seal(self.b.peer, {"n": 1})
        for wire in (signed, encrypted):
            last = alphabet.index(wire[-1])
            changed = wire[:-1] + bytes([alphabet[last | 1]])
            self.assertNotEqual(wire, changed)
            with self.assertRaises(ValueError):
                if wire == signed:
                    self.b.verify(changed.decode())
                else:
                    self.b.open(changed)

    def test_local_key_pin_and_deployment(self) -> None:
        """更换固定根、部署、本机密钥或安装随机数均无法加载原身份。"""
        device = self.root / "A"
        fake = self.root / "untrusted.pub"
        fake.write_bytes(Ed25519PrivateKey.generate().public_key().public_bytes_raw())
        with self.assertRaises(ValueError):
            Identity.load(device, fake, self.host)
        with self.assertRaises(ValueError):
            Identity.load(device, self.pin, "other.example.invalid")
        path = device / "device.key"
        original = path.read_bytes()
        for offset in (0, 32, 64):
            wrong = bytearray(original)
            wrong[offset] ^= 128
            path.write_bytes(wrong)
            with self.assertRaises(ValueError):
                Identity.load(device, self.pin, self.host)

    def test_valid_signature_on_disallowed_schema(self) -> None:
        """即使受信设备故意签署重复键、可替换算法或动态密钥头，也必须拒绝。"""
        header, body, _ = self.a.sign({"n": 1}).encode().split(b".")
        key = Ed25519PrivateKey.from_private_bytes(
            (self.root / "A/device.key").read_bytes()[:32]
        )
        duplicate = urlsafe_b64decode(body).replace(b'"n":1', b'"n":1,"n":2')
        self.assertNotEqual(duplicate, urlsafe_b64decode(body))
        original = urlsafe_b64decode(header)
        for head, content in (
            (original, duplicate),
            (original.replace(b"Ed25519", b"EdDSA"), urlsafe_b64decode(body)),
            (b'{"alg":"Ed25519",' + original[1:], urlsafe_b64decode(body)),
            (
                b'{"jku":"https://untrusted.invalid/",' + original[1:],
                urlsafe_b64decode(body),
            ),
        ):
            signing_input = urlsafe_b64encode(head) + b"." + urlsafe_b64encode(content)
            token = signing_input + b"." + urlsafe_b64encode(key.sign(signing_input))
            with self.assertRaises(ValueError):
                self.b.verify(token.decode())

    def test_signal_context_and_forwarding(self) -> None:
        """收件者不能把邀请包装成信令，也不能重新加密内层签名并转发给第三节点。"""
        algorithms = ("ECDH-ES", "A256GCM")
        header = {"alg": "ECDH-ES", "enc": "A256GCM", "cty": "JWS"}
        raw = (self.root / "B/device.key").read_bytes()
        key = OKPKey.import_key(X25519PrivateKey.from_private_bytes(raw[32:64]))
        received = jwe.decrypt_compact(
            self.a.seal(self.b.peer, {"n": 1}), key, algorithms
        )
        inner = received.plaintext
        assert inner is not None
        with self.assertRaises(ValueError):
            self.b.verify(inner.decode())
        recipient = OKPKey.import_key(
            X25519PublicKey.from_public_bytes(bytes.fromhex(self.c.peer.box))
        )
        for invalid in (inner, self.a.sign({"n": 1}).encode()):
            forwarded = jwe.encrypt_compact(
                dict(header), invalid, recipient, algorithms
            )
            with self.assertRaises(ValueError):
                self.c.open(forwarded.encode())

    def test_revision_and_proof_tampering(self) -> None:
        """轮换不会替换设备公钥，但旧收件版本和篡改证明都不能沿用。"""
        before = self.a.seal(self.b.peer, {"n": 1})
        device = self.root / "B"
        update = self.root / "rotate.csv"
        activation = self.root / "rotate.bin"
        generate(update, Account.read(device / "account.json"))
        self._command(
            "rotate", self.issuer, device / "request.json", update, activation
        )
        self._command("activate", device, self.pin, activation)
        rotated = Identity.load(device, self.pin, self.host)
        self.assertEqual(rotated.peer.box, self.b.peer.box)
        self.assertGreater(rotated.peer.revision, self.b.peer.revision)
        with self.assertRaises(ValueError):
            rotated.open(before)
        proof = rotated.peer.certificate
        with self.assertRaises(ValueError):
            self.a.verify_peer(proof.replace(rotated.peer.sign, self.c.peer.sign))
        with self.assertRaises(ValueError):
            self.a.verify_peer(proof + " ")

    def test_size_and_authentication_boundaries(self) -> None:
        """每个分段的篡改、无效密钥、超限及压缩参数在交付载荷前被拒绝。"""
        encrypted = self.a.seal(self.b.peer, {"n": 1})
        segments = encrypted.split(b".")
        for i, part in enumerate(segments):
            altered = list(segments)
            altered[i] = (b"A" if not part.startswith(b"A") else b"B") + part[1:]
            with self.assertRaises(ValueError):
                self.b.open(b".".join(altered))
        for option in ("zip", "jku"):
            params = json.loads(urlsafe_b64decode(segments[0]))
            params[option] = "DEF"
            invalid = (
                urlsafe_b64encode(json.dumps(params).encode())
                + b"."
                + encrypted.split(b".", 1)[1]
            )
            with self.assertRaises(ValueError):
                self.b.open(invalid)
        for bad in (b"", encrypted + b"=", b" " * 16385, self.a.sign({}).encode()):
            with self.assertRaises(ValueError):
                self.b.open(bad)
        with self.assertRaises(ValueError):
            self.a.seal(self.b.peer, {"huge": "x" * 16384})

    def test_standard_ed25519_vector(self) -> None:
        """RFC 8037 附录 A.5 的标准签名可由 Ed25519 验证，旧算法标记不能作为本项目邀请。"""
        public = urlsafe_b64decode(b"11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo")
        vector = (
            b"eyJhbGciOiJFZERTQSJ9.RXhhbXBsZSBvZiBFZDI1NTE5IHNpZ25pbmc."
            b"hgyY0il_MGCjP0JzlnLWG1PPOt7-09PGcvMg3AIbQR6dWbhijcNR4ki4iylGjg5BhVsPt9g7sVvpAr_MuM0KAg"
        )
        signed, signature = vector.rsplit(b".", 1)
        Ed25519PublicKey.from_public_bytes(public).verify(
            urlsafe_b64decode(signature), signed
        )
        with self.assertRaises(ValueError):
            self.b.verify(vector.decode())
