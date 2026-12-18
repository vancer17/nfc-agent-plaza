"""M3–M5 使用离线签发根和试验身份，验证消息、代次、协商与 M2 授权的绑定。"""

import asyncio
import io
import secrets
import sys
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from aioice.ice import get_host_addresses

from plaza_mqtt import (
    ControlSession,
    Failure,
    Identity,
    Negotiation,
    Pairing,
    Recovery,
    Signal,
    enroll,
    generate,
)
from plaza_rtc import ControlPeer, DirectError, DirectPeer


class NegotiationTests(unittest.IsolatedAsyncioTestCase):
    """用真实签名和文件事务验证状态转换。涉及 ICE 的用例仅在专用隔离环境运行。"""

    def setUp(self) -> None:
        """生成两台合法设备，并通过完整 M2 消息流程获得单向试验关系。"""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.host = "m3.invalid"
        issuer = self.root / "issuer"
        self.pin = issuer / "issuer.pub"
        self.status = self.root / "status.bin"
        pool = self.root / "test.csv"
        generate(pool)
        self._enroll("init", issuer, pool, self.host)
        for name in ("A", "B"):
            device = self.root / name
            artifact = device / "activation.bin"
            self._enroll("request", device, self.host)
            self._enroll("issue", issuer, device / "request.json", artifact)
            self._enroll("activate", device, self.pin, artifact)
        self._enroll("status", issuer, self.status)
        self.source, self.receiver = self._node("A"), self._node("B")
        invitation, token = self.source.invite("m2-synthetic")
        applicant, claim = self.receiver.join(token)
        first, preview = invitation.inspect(claim)
        second = applicant.inspect(preview)
        left, receipt = invitation.approve(first, second.code)
        applicant.receipt(receipt)
        right = applicant.approve(first.code)
        ack = self.receiver.pending(right.tag)
        ack.accept(invitation.commit(ack.packet))
        self.ref = left.reference
        self.lead, self.follow = (
            ("A", "B")
            if self.source.peer.node < self.receiver.peer.node
            else ("B", "A")
        )

    def _enroll(self, *args: Path | str) -> None:
        """使用 M1 的真实入口发放临时身份。

        :param args: 发证动作和临时路径。
        """
        with redirect_stdout(io.StringIO()):
            self.assertEqual(enroll(list(map(str, args))), 0)

    def _node(self, side: str) -> Pairing:
        """重新加载当前账本，不延用进程内重放缓存。

        :param side: 受测设备代号。
        """
        device = self.root / side
        return Pairing(device, device / "pair-state", self.pin, self.status, self.host)

    def _round(self) -> tuple[Negotiation, Negotiation]:
        """两端重启后，确定的发起方向不因进程顺序变化。"""
        return (
            Negotiation(self._node(self.lead), self.ref, lab=True),
            Negotiation(self._node(self.follow), self.ref, lab=True),
        )

    def _change(self, packet: Signal, from_side: str, **fields: object) -> Signal:
        """让真实对端以自己的密钥签署语义无效的消息，验证单独验签不等于批准。

        :param packet: 本轮原始密文。
        :param from_side: 原设备方向。
        :param fields: 替换的动作内部字段。
        """
        sender = Identity.load(self.root / from_side, self.pin, self.host)
        receiver = Identity.load(
            self.root / ("B" if from_side == "A" else "A"), self.pin, self.host
        )
        _, data = receiver.open(packet.ciphertext)
        body = data["body"]
        assert isinstance(body, dict)
        body.update(fields)
        data["mid"] = secrets.token_hex(16)
        return replace(packet, ciphertext=sender.seal(receiver.peer, data))

    def test_only_active_authenticated_route(self) -> None:
        """未激活、篡改关联号、过期及撤权后不能继续协商。"""
        with self.assertRaises(ValueError):
            Negotiation(self.source, "nonexistent")
        first, second = self._round()
        self.assertTrue(first.leader)
        self.assertFalse(second.leader)
        self.assertNotEqual(first.requester, second.requester)
        with self.assertRaises(ValueError):
            second.hello()
        hello = first.hello()
        for invalid in (
            replace(hello, request_id=secrets.token_hex(16)),
            replace(hello, tag=secrets.token_hex(16)),
            self._change(hello, self.lead, relation="0" * 64),
        ):
            with self.assertRaises(ValueError):
                second.welcome(invalid)
        with (
            patch("time.time", return_value=time.time() + 31),
            self.assertRaises(ValueError),
        ):
            second.welcome(hello)
        self._node(self.follow).revoke(first.tag)
        with self.assertRaises(ValueError):
            second.welcome(first.hello())
        with self.assertRaises(ValueError):
            second.check()

    def test_retry_fresh_mid_same_generation(self) -> None:
        """丢失首次应答时可重签同一挑战，不能以新挑战接管待确认轮次。"""
        first, second = self._round()
        hello = first.hello()
        lost = second.welcome(hello)
        with self.assertRaises(ValueError):
            second.welcome(hello)
        with self.assertRaises(ValueError):
            second.welcome(self._change(hello, self.lead, nonce=secrets.token_hex(32)))
        with self.assertRaises(ValueError):
            first.contact(self._change(lost, self.follow, generation="f" * 64))
        first.contact(second.welcome(first.hello()))
        with self.assertRaises(ValueError):
            first.contact(lost)
        with self.assertRaises(ValueError):
            first.hello()
        with self.assertRaises(ValueError):
            _ = first.binding

    def test_different_carrier_and_request(self) -> None:
        """旧请求和文件路径的应答不能用于新的 MQTT 连接。"""
        first, second = self._round()
        ack = second.welcome(first.hello())
        other, _ = self._round()
        with self.assertRaises(ValueError):
            other.contact(ack)
        manual = Negotiation(self._node(self.follow), self.ref, lab=True, manual=True)
        with self.assertRaises(ValueError):
            first.contact(manual.welcome(first.hello()))
        control = Negotiation(self._node(self.follow), self.ref, lab=True, control=True)
        with self.assertRaises(ValueError):
            first.contact(control.welcome(first.hello()))

    def test_envelope_size_distinguishes_offer_from_control(self) -> None:
        """仅完整 SDP 可使用更大密文预算，外层和解密层都需检查。"""
        author = Identity.load(self.root / "A", self.pin, self.host)
        reader = Identity.load(self.root / "B", self.pin, self.host)
        payload: dict[str, object] = {"sdp": "x" * 16384}
        with self.assertRaises(ValueError):
            author.seal(reader.peer, payload)
        wire = author.seal(reader.peer, payload, sdp=True)
        frame = replace(self._round()[0].hello(), ciphertext=wire)
        self.assertFalse(frame.valid())
        self.assertTrue(frame.valid(sdp=True))
        with self.assertRaises(ValueError):
            reader.open(wire)
        self.assertEqual(reader.open(wire, sdp=True)[1], payload)
        with self.assertRaises(ValueError):
            author.seal(reader.peer, {"sdp": "x" * 65536}, sdp=True)

    @unittest.skipUnless(
        set(get_host_addresses(use_ipv4=True, use_ipv6=True)) == {"192.0.2.15"},
        "需要隔离实验网卡",
    )
    async def test_round_restart_and_transcript(self) -> None:
        """重放旧问候也无法让旧 SDP 进入新一轮，双方 DTLS 和原始提议摘要必须匹配。"""
        leader, follower = self._round()
        first = leader.hello()
        leader.contact(follower.welcome(first))
        left, right = DirectPeer(lab=True), DirectPeer(lab=True)
        self.addAsyncCleanup(left.close)
        self.addAsyncCleanup(right.close)
        offer = leader.describe(await left.offer())
        _, restarted = self._round()
        restarted.welcome(first)
        with self.assertRaises(ValueError):
            restarted.accept(offer)
        with self.assertRaises(ValueError):
            follower.accept(self._change(offer, self.lead, dtls="0" * 64))
        with self.assertRaises(ValueError):
            follower.accept(self._change(offer, self.lead, offer="0" * 64))
        remote = follower.accept(offer)
        with self.assertRaises(ValueError):
            follower.accept(offer)
        answer = follower.describe(await right.answer(remote))
        with self.assertRaises(ValueError):
            leader.accept(self._change(answer, self.follow, offer="0" * 64))
        with self.assertRaises(ValueError):
            leader.accept(self._change(answer, self.follow, dtls="0" * 64))
        await left.accept(leader.accept(answer))
        self.assertEqual(leader.binding, follower.binding)
        with self.assertRaises(ValueError):
            leader.accept(answer)
        self.source.revoke(leader.tag)
        with self.assertRaises(ValueError):
            _ = (leader if self.lead == "A" else follower).binding

    async def _control_pair(self) -> tuple[ControlSession, ControlSession]:
        """隔离网卡上的真实双端 M2 身份、M4 握手及 DTLS 控制连接。"""
        if set(get_host_addresses(use_ipv4=True, use_ipv6=True)) != {"192.0.2.15"}:
            self.skipTest("需要隔离实验网卡")
        leader = Negotiation(self._node(self.lead), self.ref, lab=True, control=True)
        follower = Negotiation(
            self._node(self.follow), self.ref, lab=True, control=True
        )
        leader.contact(follower.welcome(leader.hello()))
        left = ControlPeer(lab=True, authorize=leader.check)
        right = ControlPeer(lab=True, authorize=follower.check)
        self.addAsyncCleanup(left.close)
        self.addAsyncCleanup(right.close)
        remote = follower.accept(leader.describe(await left.offer()))
        await left.accept(leader.accept(follower.describe(await right.answer(remote))))
        await asyncio.gather(left.ready(leader.binding), right.ready(follower.binding))
        first = ControlSession(left, leader, watch=False)
        second = ControlSession(right, follower, watch=False)
        return (second, first) if first.requester else (first, second)

    async def test_control_options_must_match(self) -> None:
        """任一端没有批准相同试验时，两端都不能开始业务。"""
        source, viewer = await self._control_pair()

        async def forbidden() -> None:
            """不应进入业务。"""
            self.fail("试验范围不匹配")

        results = await asyncio.gather(
            source.run({"views": 0}, forbidden),
            viewer.run({"views": 1}, forbidden),
            return_exceptions=True,
        )
        for result in results:
            self.assertIsInstance(result, DirectError)
            self.assertEqual(str(result), "arguments")

    async def test_idle_revocation(self) -> None:
        """独立进程在无业务流量时撤权，本端主动关停，不等待下一次心跳。"""
        source, viewer = await self._control_pair()
        ready = asyncio.Barrier(3)

        async def wait_idle() -> None:
            """无业务唤醒时也须能由守卫取消。"""
            await ready.wait()
            await asyncio.sleep(5)
            self.fail("未按时停止")

        async def revoke() -> None:
            """仅共享本机临时账本，撤权端没有控制通道对象。"""
            await ready.wait()
            manager = await asyncio.create_subprocess_exec(
                sys.executable,
                "-BP",
                "-c",
                "import sys\n"
                "from pathlib import Path\n"
                "from plaza_mqtt import Negotiation, Pairing\n"
                "root = Path(sys.argv[1])\n"
                "a = Pairing(root/'A', root/'A'/'pair-state', root/'issuer'/'issuer.pub', root/'status.bin', sys.argv[2])\n"
                "a.revoke(Negotiation(a,sys.argv[3]).tag)",
                str(self.root),
                self.host,
                self.ref,
            )
            self.assertEqual(await manager.wait(), 0)

        async with asyncio.timeout(2):
            results = await asyncio.gather(
                source.run({}, wait_idle),
                viewer.run({}, wait_idle),
                revoke(),
                return_exceptions=True,
            )
        self.assertEqual(
            [str(value) for value in results], ["authorization", "closed", "None"]
        )

    async def test_control_old_response(self) -> None:
        """合法对端用新帧序号重发已完成请求的答复，不能冒充下一条结果。"""
        source, viewer = await self._control_pair()

        async def repeat() -> None:
            """故意让两次应答引用相同请求。"""
            frame = await source.receive(source.action)
            source.send(source.action, {"sample": 12}, response=frame)
            await source.receive(source.action)
            source.send(source.action, {"sample": 12}, response=frame)

        async def receive() -> None:
            """相同操作和结果也必须逐一匹配。"""
            self.assertEqual(await viewer.request(viewer.action, {}), {"sample": 12})
            await viewer.request(viewer.action, {})
            self.fail("收到了旧应答")

        serving = asyncio.create_task(source.run({}, repeat))
        try:
            async with asyncio.timeout(2):
                with self.assertRaisesRegex(DirectError, "correlation"):
                    await viewer.run({}, receive)
        finally:
            serving.cancel()
            await asyncio.gather(serving, return_exceptions=True)

    def _recovery(self, *, synced: bool = True, limit: int = 2) -> Recovery:
        """使用已批准的真实临时关系，不执行任何外部网络调用。

        :param synced: 当前试验的本地时钟是否可信。
        :param limit: 试验外层期限。
        """
        return Recovery(
            "A",
            Negotiation(self.source, self.ref, control=True, recovery=True),
            limit=limit,
            rounds=1,
            age=0,
            probe=None,
            synchronized=lambda: synced,
        )

    def test_mode_and_generation_isolation(self) -> None:
        """M4 响应和前一代真实 M5 签名响应都不能推进当前协商。"""
        first = Negotiation(
            self._node(self.lead), self.ref, control=True, recovery=True
        )
        previous = Negotiation(
            self._node(self.follow), self.ref, control=True, recovery=True
        )
        old = previous.welcome(first.hello())
        current = Negotiation(
            self._node(self.lead), self.ref, control=True, recovery=True
        )
        other = Negotiation(self._node(self.follow), self.ref, control=True)
        with self.assertRaises(ValueError):
            current.contact(old)
        with self.assertRaises(ValueError):
            current.contact(other.welcome(current.hello()))
        fresh = Negotiation(
            self._node(self.follow), self.ref, control=True, recovery=True
        )
        current.contact(fresh.welcome(current.hello()))
        with self.assertRaises(ValueError):
            current.contact(old)

    async def test_manual_retry_coalesces(self) -> None:
        """首次信令失败后合并立即重试请求，未并行建连且不用等满一秒。"""
        recovery = self._recovery()
        attempts = 0

        async def connect() -> None:
            """模拟第一次代理不可用，恢复时只允许一次新连接。"""
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                asyncio.get_running_loop().call_soon(recovery.retry_now)
                asyncio.get_running_loop().call_soon(recovery.retry_now)
                raise ConnectionRefusedError

        events = io.StringIO()
        with redirect_stdout(events):
            async with asyncio.timeout(0.7):
                await recovery.run(connect)
        self.assertEqual(attempts, 2)
        self.assertEqual(events.getvalue().count('"diagnostic": "manual"'), 1)
        self.assertIn('"delay_ms": 1000', events.getvalue())

    async def test_unsynced_cannot_force_dial(self) -> None:
        """等待校时时不接受人工强制发布，耗尽外层预算后明确结束。"""
        recovery = self._recovery(synced=False, limit=1)
        recovery.retry_now()

        async def forbidden() -> None:
            """校时失败必须阻止启动信令。"""
            self.fail("不应连接")

        events = io.StringIO()
        with (
            redirect_stdout(events),
            self.assertRaisesRegex(DirectError, "recovery_limit"),
        ):
            await recovery.run(forbidden)
        self.assertIn("unsynced", events.getvalue())

    async def test_revoked_during_backoff(self) -> None:
        """在等待信令重试期间撤销，禁止再次拨号。"""
        attempts = 0
        recovery = self._recovery()

        async def fail() -> None:
            """模拟首次断线与独立的本地撤权。"""
            nonlocal attempts
            attempts += 1
            self._node("A").revoke(Negotiation(self.source, self.ref).tag)
            raise Failure("signal_disconnected")

        with redirect_stdout(io.StringIO()), self.assertRaises(ValueError):
            await recovery.run(fail)
        self.assertEqual(attempts, 1)

    async def test_broker_denial_stops(self) -> None:
        """明确的云端停用和发布授权拒绝不应进入循环重试。"""
        for stage in (
            "signal_connect_denied",
            "signal_subscribe_denied",
            "signal_publish_denied",
        ):
            attempts = 0

            async def denied(reason: str = stage) -> None:
                """模拟云端显式拒绝。

                :param reason: 云端明确拒绝的阶段。
                """
                nonlocal attempts
                attempts += 1
                raise Failure(reason)

            with (
                redirect_stdout(io.StringIO()),
                self.assertRaisesRegex(DirectError, "authorization"),
            ):
                await self._recovery().run(denied)
            self.assertEqual(attempts, 1)

    def test_refresh_keeps_grant_but_rejects_replay_and_revocation(self) -> None:
        """同一关系可使用更新的签名清单，旧版本或已撤销的对端都不能恢复。"""
        keeper = Negotiation(self.source, self.ref, control=True, recovery=True)
        scope = keeper.grant
        original = self.status.read_bytes()
        next_status = self.root / "next.bin"
        self._enroll("status", self.root / "issuer", next_status)
        next_status.replace(self.status)
        self.assertEqual(keeper.grant, scope)
        # 独立进程读到更新版本后，本端不应再引用旧状态。
        self.assertEqual(self._node("A").active(keeper.tag).grant, scope)
        current = self.status.read_bytes()
        self.status.write_bytes(original)
        with self.assertRaises(ValueError):
            keeper.check()
        self.status.write_bytes(current)
        keeper.check()
        self._enroll("revoke", self.root / "issuer", self.root / "B" / "request.json")
        self._enroll("status", self.root / "issuer", next_status)
        next_status.replace(self.status)
        with self.assertRaises(ValueError):
            keeper.check()
        self.status.write_bytes(current)
        with self.assertRaises(ValueError):
            self._node("A")

    def test_repeated_checks_observe_changed_authority(self) -> None:
        """复用已验证内容时仍须检查等长篡改、密钥变化和其他进程的撤权。"""
        keeper = Negotiation(self.source, self.ref, control=True, recovery=True)
        keeper.check()
        keeper.check()
        book = self.root / "A" / "pair-state"
        for path in (self.status, book / "pairs.bin", book / "pairs.key"):
            with self.subTest(path=path.name):
                original = path.read_bytes()
                path.write_bytes(original[:-1] + bytes([original[-1] ^ 1]))
                with self.assertRaises(ValueError):
                    keeper.check()
                path.write_bytes(original)
                keeper.check()
        self._node("A").revoke(keeper.tag)
        with self.assertRaises(ValueError):
            keeper.check()

    async def test_expired_budget_does_not_spin(self) -> None:
        """即使到期任务尚未调度，本轮也不得连续轮询或拨号。"""
        recovery = self._recovery(limit=0, synced=False)

        async def forbidden() -> None:
            """零预算必须在任何连接前停止。"""
            self.fail("不应在期限后上线")

        with (
            redirect_stdout(io.StringIO()),
            self.assertRaisesRegex(DirectError, "recovery_limit"),
        ):
            await recovery.run(forbidden)
