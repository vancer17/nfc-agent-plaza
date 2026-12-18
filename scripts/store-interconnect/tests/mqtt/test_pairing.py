"""以独立临时签发根和三个合成节点验证配对状态机，不使用云账户或实际业务。"""

import io
import secrets
import tempfile
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
from threading import Barrier
from unittest.mock import patch

from plaza_mqtt import (
    Account,
    Applicant,
    Failure,
    Grant,
    Identity,
    Invitation,
    Pairing,
    Relation,
    Review,
    Signal,
    enroll,
    generate,
)


class PairingTests(unittest.TestCase):
    """覆盖从带外导入到最终确认、恢复、轮换及撤销的状态边界。"""

    def setUp(self) -> None:
        """每个用例使用全新签发状态，隔离配对的防回退记录。"""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.issuer = self.root / "issuer"
        self.pin = self.issuer / "issuer.pub"
        self.host = "example.invalid"
        self.status = self.root / "status.bin"
        pool = self.root / "pool.csv"
        generate(pool)
        self._run("init", self.issuer, pool, self.host)
        for name in "ABC":
            device = self.root / name
            activation = device / "activation.bin"
            self._run("request", device, self.host)
            self._run("issue", self.issuer, device / "request.json", activation)
            self._run("activate", device, self.pin, activation)
        self._run("status", self.issuer, self.status)
        self.a, self.b, self.c = [self._node(name) for name in "ABC"]

    def _run(self, *args: str | Path) -> None:
        """执行隔离发证命令，禁止记录原始身份信息。

        :param args: 本地临时文件和发证动作。
        """
        with redirect_stdout(io.StringIO()):
            self.assertEqual(enroll(list(map(str, args))), 0)

    def _node(self, name: str, status: Path | None = None) -> Pairing:
        """从磁盘恢复本机。

        :param name: 合成节点。
        :param status: 轮换或停用后刷新过的清单。
        """
        path = self.root / name
        return Pairing(
            path, path / "pair-state", self.pin, status or self.status, self.host
        )

    def _review(self) -> tuple[Invitation, Applicant, Review, str]:
        """产生经双方独立计算并核对一致的申请。"""
        invitation, token = self.a.invite("test-traffic")
        applicant, claim = self.b.join(token)
        first, wire = invitation.inspect(claim)
        second = applicant.inspect(wire)
        self.assertEqual(first, second)
        self.assertEqual(first.code, second.code)
        return invitation, applicant, first, token

    def _reserve(self) -> tuple[Invitation, Relation, Relation, str]:
        """双方管理员都确认，仍未在新主题提交。"""
        invitation, applicant, review, token = self._review()
        left, receipt = invitation.approve(review, review.code)
        self.assertEqual(applicant.receipt(receipt), left.tag)
        right = applicant.approve(review.code)
        self.assertEqual(left.tag, right.tag)
        self.assertNotEqual(left.tag, invitation.tag)
        self.assertEqual(left.reference, right.reference)
        return invitation, left, right, token

    def test_no_early_access_or_replayed_completion(self) -> None:
        """任一确认缺失均不能双端开通，状态查询也不能代替初次确认。"""
        invitation, left, right, token = self._reserve()
        for node in (self.a, self.b):
            with self.assertRaises(ValueError):
                node.active(left.tag)
        query = self.b.pending(left.tag, retry=True)
        with self.assertRaises(ValueError):
            self.a.answer_status(query.packet)
        with self.assertRaises(ValueError):
            invitation.commit(query.packet)
        ack = self.b.pending(left.tag)
        final = invitation.commit(ack.packet)
        self.assertEqual(self._node("A").active(left.tag), left)
        with self.assertRaises(ValueError):
            self.b.active(left.tag)
        ack.accept(final)
        self.assertEqual(self._node("B").active(right.tag), right)
        with self.assertRaises(ValueError):
            ack.accept(final)
        with self.assertRaises(ValueError):
            invitation.commit(ack.packet)
        with self.assertRaises(ValueError):
            self._node("B").join(token)
        for side in "AB":
            journal = self.root / side / "pair-state" / "pairs.bin"
            self.assertEqual(journal.stat().st_mode & 0o777, 0o600)
            for clear in (left.tag, left.certificate, token, left.grant.resource):
                self.assertNotIn(clear.encode(), journal.read_bytes())

    def test_concurrent_claims_allow_one_winner(self) -> None:
        """两名合法申请者在同一屏障同时获批，只有唯一获批者能完成。"""
        invitation, token = self.a.invite("trial")
        candidates: list[tuple[Pairing, Applicant, Review]] = []
        for node in (self.b, self.c):
            app, claim = node.join(token)
            review, preview = invitation.inspect(claim)
            self.assertEqual(app.inspect(preview), review)
            candidates.append((node, app, review))
        self.assertNotEqual(candidates[0][2].code, candidates[1][2].code)
        barrier = Barrier(2, timeout=5)

        def approve(index: int) -> tuple[int, Relation, Signal] | None:
            """并行抢占限用一次的配对记录。

            :param index: 候选序号。
            """
            review = candidates[index][2]
            barrier.wait()
            try:
                row, receipt = invitation.approve(review, review.code)
            except ValueError:
                return None
            return index, row, receipt

        with ThreadPoolExecutor(max_workers=2) as pool:
            winners = [r for r in pool.map(approve, range(2)) if r]
        self.assertEqual(len(winners), 1)
        index, left, receipt = winners[0]
        node, applicant, review = candidates[index]
        loser, rejected, _ = candidates[1 - index]
        with self.assertRaises(ValueError):
            rejected.receipt(receipt)
        applicant.receipt(receipt)
        right = applicant.approve(review.code)
        ack = node.pending(left.tag)
        ack.accept(invitation.commit(ack.packet))
        self.assertEqual(node.active(left.tag), right)
        self.assertEqual(self.a.active(left.tag).certificate, node.peer.certificate)
        with self.assertRaises(ValueError):
            loser.active(left.tag)

    def test_lost_result_restart_rejects_previous_challenge(self) -> None:
        """两端重启后只查询同一授权，新挑战令原收据作废。"""
        invitation, left, right, _ = self._reserve()
        old = self.b.pending(left.tag)
        dropped = invitation.commit(old.packet)
        a, b = self._node("A"), self._node("B")
        self.assertEqual(
            a.resume_route(left.reference, source=True), (left.tag, b.peer.username)
        )
        self.assertEqual(
            b.resume_route(left.reference, source=False), (left.tag, a.peer.username)
        )
        with self.assertRaises(ValueError):
            b.resume_route(left.reference, source=True)
        retry = b.pending(left.tag, retry=True)
        with self.assertRaises(ValueError):
            old.accept(dropped)
        with self.assertRaises(ValueError):
            retry.accept(dropped)
        retry.accept(a.answer_status(retry.packet))
        self.assertEqual(b.active(left.tag), right)
        with self.assertRaises(ValueError):
            b.pending(left.tag, retry=True)

    def test_wrong_confirmation_or_cancel(self) -> None:
        """错误核对码、被替换的范围与漏收据不会触发开通。"""
        invitation, app, review, _ = self._review()
        with self.assertRaises(ValueError):
            invitation.approve(review, "")
        with self.assertRaises(ValueError):
            invitation.approve(
                replace(review, grant=replace(review.grant, resource="other")),
                review.code,
            )
        with self.assertRaises(ValueError):
            app.approve(review.code)
        row, receipt = invitation.approve(review, review.code)
        app.receipt(receipt)
        with self.assertRaises(ValueError):
            app.approve("bad")
        invitation.cancel()
        with self.assertRaises(ValueError):
            self.a.active(row.tag)
        with self.assertRaises(ValueError):
            invitation.approve(review, review.code)

    def test_decline_notifies_only_current_peer(self) -> None:
        """任一端拒绝均令双方退出当前流程，不能继续确认。"""
        invitation, app, review, _ = self._review()
        declined = invitation.decline(review)
        with self.assertRaisesRegex(Failure, "peer_declined"):
            app.receipt(declined)
        with self.assertRaises(ValueError):
            invitation.approve(review, review.code)
        invitation, app, review, _ = self._review()
        row, receipt = invitation.approve(review, review.code)
        app.receipt(receipt)
        with self.assertRaises(ValueError):
            invitation.commit(declined)
        with self.assertRaisesRegex(Failure, "peer_declined"):
            invitation.commit(app.decline())
        with self.assertRaises(ValueError):
            app.approve(review.code)
        with self.assertRaises(ValueError):
            self.a.active(row.tag)

    def test_wire_binding_replay_and_secret(self) -> None:
        """错路由、重放、密文篡改、持合法身份却没有秘密或伪造业务动作均失败。"""
        invitation, token = self.a.invite("trial")
        with self.assertRaises(ValueError):
            self.a.join(token)
        _, claim = self.b.join(token)
        modified = bytearray(claim.ciphertext)
        modified[-6] = ord("A") if modified[-6] != ord("A") else ord("B")
        for bad in (
            replace(claim, recipient=self.c.peer.username),
            replace(claim, sender=self.c.peer.username),
            replace(claim, tag="a" * 32),
            replace(claim, request_id="f" * 32),
            replace(claim, ciphertext=bytes(modified)),
        ):
            with self.assertRaises(ValueError):
                invitation.inspect(bad)
        a = Identity.load(self.root / "A", self.pin, self.host)
        b = Identity.load(self.root / "B", self.pin, self.host)
        _, data = a.open(claim.ciphertext)
        original = data["body"]
        assert isinstance(original, dict)
        for change in (
            {"body": dict(original, secret="0" * 64)},
            {"type": "traffic.summary.read"},
            {"broker": "other.invalid"},
            {"reply": claim.topic},
            {"v": True},
        ):
            wire = b.seal(a.peer, {**data, **change, "mid": secrets.token_hex(16)})
            with self.assertRaises(ValueError):
                invitation.inspect(replace(claim, ciphertext=wire))
        invitation.inspect(claim)
        with self.assertRaises(ValueError):
            invitation.inspect(claim)

    def test_scope_changed_in_transit(self) -> None:
        """即使来源节点重新签名，修改后的授权与邀请承诺不符仍失败。"""
        invitation, token = self.a.invite("trial")
        app, claim = self.b.join(token)
        _, preview = invitation.inspect(claim)
        a = Identity.load(self.root / "A", self.pin, self.host)
        b = Identity.load(self.root / "B", self.pin, self.host)
        _, data = b.open(preview.ciphertext)
        body = data["body"]
        assert isinstance(body, dict)
        body["resource"] = "other"
        with self.assertRaises(ValueError):
            app.inspect(replace(preview, ciphertext=a.seal(b.peer, data)))
        with self.assertRaises(ValueError):
            Grant("trial", int(time.time()) + 20, action="video.read")
        with self.assertRaises(ValueError):
            Grant("trial", int(time.time()) + 20, version=True)

    def test_message_invitation_and_admin_deadlines(self) -> None:
        """单条消息仅三十秒，管理员已验签的收据可在五分钟内核对。"""
        invitation, token = self.a.invite("trial")
        _, claim = self.b.join(token)
        with (
            patch("time.time", return_value=time.time() + 31),
            self.assertRaises(ValueError),
        ):
            invitation.inspect(claim)
        invitation, app, review, token = self._review()
        left, receipt = invitation.approve(review, review.code)
        app.receipt(receipt)
        with patch("time.time", return_value=time.time() + 61):
            self.assertEqual(app.approve(review.code).tag, left.tag)
        with patch("time.time", return_value=time.time() + 301):
            with self.assertRaises(ValueError):
                self.c.join(token)
            with self.assertRaises(ValueError):
                self.b.pending(left.tag)
            with self.assertRaises(ValueError):
                invitation.commit(claim)
            with self.assertRaises(ValueError):
                self.a.answer_status(self.b.pending(left.tag, retry=True).packet)

    def test_revocation_cannot_be_reopened(self) -> None:
        """撤销后无法通过恢复或重复邀请重开，重配需要全新标签。"""
        invitation, left, _, token = self._reserve()
        ack = self.b.pending(left.tag)
        invitation.commit(ack.packet)
        self.a.revoke(left.tag)
        retry = self.b.pending(left.tag, retry=True)
        with self.assertRaises(ValueError):
            self._node("A").answer_status(retry.packet)
        with self.assertRaises(ValueError):
            self.b.join(token)
        fresh, new, _, _ = self._reserve()
        self.assertNotEqual(new.tag, left.tag)
        fresh.cancel()

    def test_rotation_binds_both_revisions_and_prevents_status_rollback(self) -> None:
        """刷新后的清单阻止任一端继续使用旧关系，撤下本机时也记住最新序号。"""
        invitation, left, _, _ = self._reserve()
        ack = self.b.pending(left.tag)
        ack.accept(invitation.commit(ack.packet))
        waiting, token = self.a.invite("other")
        _, old = self.b.join(token)
        device = self.root / "B"
        change, artifact = self.root / "rotate.csv", self.root / "change.bin"
        generate(change, Account.read(device / "account.json"))
        self._run("rotate", self.issuer, device / "request.json", change, artifact)
        updated = self.root / "updated.bin"
        self._run("status", self.issuer, updated)
        with self.assertRaises(ValueError):
            self._node("B", updated)
        with self.assertRaises(ValueError):
            self._node("B")
        self._run("activate", device, self.pin, artifact)
        a, b = self._node("A", updated), self._node("B", updated)
        for node in (a, b, self.a, self.b):
            with self.assertRaises(ValueError):
                node.active(left.tag)
        with self.assertRaises(ValueError):
            waiting.inspect(old)
        with self.assertRaises(ValueError):
            self._node("A")
        fresh, token = a.invite("other")
        fresh.inspect(b.join(token)[1])

    def test_revoked_identity_and_expired_or_altered_list(self) -> None:
        """停用、签名损坏、试图跨部署或使用过期清单时拒绝启动。"""
        self._run("revoke", self.issuer, self.root / "C" / "request.json")
        updated = self.root / "updated.bin"
        self._run("status", self.issuer, updated)
        invitation, token = self.c.invite("trial")
        with self.assertRaises(ValueError):
            self._node("A", updated).join(token)
        with self.assertRaises(ValueError):
            self._node("C", updated)
        with self.assertRaises(ValueError):
            Pairing(
                self.root / "A",
                self.root / "foreign",
                self.pin,
                updated,
                "other.invalid",
            )
        with (
            patch("time.time", return_value=time.time() + 86401),
            self.assertRaises(ValueError),
        ):
            self._node("B")
        updated.write_bytes(updated.read_bytes()[:-1] + b"!")
        with self.assertRaises(ValueError):
            self._node("B", updated)
        invitation.cancel()

    def test_refresh_does_not_extend_authorization(self) -> None:
        """刷新签发状态允许读取原关系，但不能延长管理员确认的共享期限。"""
        invitation, left, right, _ = self._reserve()
        ack = self.b.pending(left.tag)
        ack.accept(invitation.commit(ack.packet))
        for delta in (-1, 0):
            moment = left.grant.until + delta
            updated = self.root / f"refresh-{delta}.bin"
            with (
                patch("time.time", return_value=moment),
                patch("time.time_ns", return_value=moment * 1_000_000_000),
            ):
                self._run("status", self.issuer, updated)
                for name, expected in (("A", left), ("B", right)):
                    node = self._node(name, updated)
                    if delta < 0:
                        self.assertEqual(node.active(left.tag), expected)
                    else:
                        with self.assertRaises(ValueError):
                            node.active(left.tag)

    def test_local_journal_rejects_tamper(self) -> None:
        """篡改本机密文不会被当成空白授权账本。"""
        self._reserve()
        path = self.root / "A" / "pair-state" / "pairs.bin"
        data = path.read_bytes()
        path.write_bytes(data[:-1] + bytes([data[-1] ^ 1]))
        with self.assertRaises(ValueError):
            self._node("A")
        path.unlink()
        with self.assertRaises(ValueError):
            self._node("A")
