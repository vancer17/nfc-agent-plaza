"""M4 离线控制协议测试。固定墙钟验证帧时限，用独立单调时间验证双向挑战。"""

import json
import unittest
from unittest.mock import patch

from plaza_mqtt import ControlCodec, Frame, Grant, Heartbeat
from plaza_rtc import DirectError

_NOW = 1_800_000_000_000  # 固定的 Unix 毫秒，仅用于验证相对时限。
_BINDING = "a" * 64  # 同一次已通过双方确认的协商摘要。


def _change(text: str, **fields: object) -> str:
    """按线上格式重写指定字段，区分语义拒绝与格式拒绝。

    :param text: 合法的完整帧。
    :param fields: 由测试对端替换或追加的字段。
    """
    data = json.loads(text)
    data.update(fields)
    return json.dumps(data, sort_keys=True, separators=(",", ":"))


class ControlCodecTests(unittest.TestCase):
    """用相反角色的两端编码器验证会话、方向、授权和有序交付。"""

    def setUp(self) -> None:
        """每个用例使用同一合成只读授权和独立的计数器。"""
        clock = patch("time.time_ns", return_value=_NOW * 1_000_000)
        clock.start()
        self.addCleanup(clock.stop)
        self.grant = Grant("m4-synthetic", _NOW // 1000 + 3600)
        self.a = ControlCodec(_BINDING, self.grant, False, watch=False)
        self.b = ControlCodec(_BINDING, self.grant, True, watch=False)

    def test_context_and_strict_encoding(self) -> None:
        """必须绑定会话、授权版本、资源及发送者，拒绝扩展字段与类型混淆。"""
        text = self.b.encode("open", {})
        mutations: tuple[dict[str, object], ...] = (
            {"v": 2},
            {"session": "b" * 64},
            {"from": "A"},
            {"resource": "other"},
            {"version": True},
            {"extra": "value"},
            {"seq": 1.0},
            {"op": None},
            {"body": []},
            {"body": {"count": float("nan")}},
            {"body": {"count": float("inf")}},
            {"body": {"count": 1.25}},
            {"reply": False},
            {"reply": -1},
            {"until": str(_NOW + 1)},
        )
        for fields in mutations:
            with self.subTest(fields=fields), self.assertRaises(DirectError):
                self.a.decode(_change(text, **fields))
        for bad in ("[]", "{", text + " ", '{"v":1,' + text[1:]):
            with (
                self.subTest(text=bad),
                self.assertRaisesRegex(DirectError, "protocol"),
            ):
                self.a.decode(bad)
        self.assertEqual(self.a.decode(text).seq, 1)

    def test_replay_and_gap(self) -> None:
        """同一方向必须连续交付，乱序、重复与跨会话重放都不能推进序号。"""
        first = self.a.encode("open", {})
        second = self.a.encode("ping", {"nonce": "c" * 32})
        other = ControlCodec("f" * 64, self.grant, True, watch=False)
        with self.assertRaises(DirectError):
            other.decode(first)
        with self.assertRaises(DirectError):
            self.b.decode(second)
        self.assertEqual(self.b.decode(first).seq, 1)
        with self.assertRaises(DirectError):
            self.b.decode(first)
        self.assertEqual(self.b.decode(second).seq, 2)

    def test_deadlines_at_decode_and_delivery(self) -> None:
        """双端拒绝过期及远超时钟容差的帧，已解码请求在交付前还要复核。"""
        wire = self.b.encode(self.grant.action, {})
        for until in (_NOW - 1, _NOW, _NOW + 6001):
            with (
                self.subTest(until=until),
                self.assertRaisesRegex(DirectError, "expired"),
            ):
                self.a.decode(_change(wire, until=until))
        request: Frame = self.a.decode(wire)
        self.assertEqual(request.until, _NOW + 3000)
        self.assertEqual(self.b.deadline, request.until)
        with patch("time.time_ns", return_value=(request.until - 1) * 1_000_000):
            reply = self.a.encode(request.op, {"count": 3}, response=request)
            answer = self.b.decode(reply)
            self.assertEqual((answer.reply, answer.until), (request.seq, request.until))
        with patch("time.time_ns", return_value=request.until * 1_000_000):
            with self.assertRaisesRegex(DirectError, "expired"):
                answer.check_time()
            with self.assertRaisesRegex(DirectError, "expired"):
                self.a.encode(request.op, {}, response=request)

    def test_operation_and_direction(self) -> None:
        """只有 B 能主动查询或发起结束，不能把未知方法交由本地执行。"""
        for op in (self.grant.action, "finish"):
            with self.assertRaisesRegex(DirectError, "direction"):
                self.a.encode(op, {})
            request = self.a.decode(self.b.encode(op, {}))
            with self.assertRaisesRegex(DirectError, "direction"):
                self.b.encode(op, {}, response=request)
            reply = self.a.encode(op, {}, response=request)
            with self.assertRaisesRegex(DirectError, "direction"):
                self.b.decode(_change(reply, reply=0))
            self.assertEqual(self.b.decode(reply).reply, request.seq)
        with self.assertRaisesRegex(DirectError, "operation"):
            self.b.encode("camera.remove", {})
        wire = self.b.encode("ping", {})
        with self.assertRaisesRegex(DirectError, "operation"):
            self.a.decode(_change(wire, op="camera.remove"))

    def test_response_correlation(self) -> None:
        """心跳确认必须答复一条挑战，查询响应不能冒用其他动作或未来请求号。"""
        ping = self.a.decode(self.b.encode("ping", {"nonce": "c" * 32}))
        with self.assertRaisesRegex(DirectError, "correlation"):
            self.a.encode("pong", {})
        for op in ("open", "ping", self.grant.action):
            with (
                self.subTest(op=op),
                self.assertRaisesRegex(DirectError, "correlation"),
            ):
                self.a.encode(op, {}, response=ping)
        pong = self.a.encode("pong", ping.body, response=ping)
        for reply in (0, ping.seq + 1):
            with self.assertRaises(DirectError):
                self.b.decode(_change(pong, reply=reply))
        self.assertEqual(self.b.decode(pong).reply, ping.seq)

    def test_watch_requires_both_endpoints(self) -> None:
        """一端批准画面不能扩大另一端的查询权限，视频各阶段均需独立许可。"""
        for op in ("video.open", "video.start", "video.close"):
            approved = ControlCodec(_BINDING, self.grant, True, watch=True)
            with (
                self.subTest(op=op),
                self.assertRaisesRegex(DirectError, "authorization"),
            ):
                self.b.encode(op, {})
            with self.assertRaisesRegex(DirectError, "authorization"):
                self.a.decode(approved.encode(op, {}))

    def test_large_payload_only_for_video_offer(self) -> None:
        """只有显式授权的视频协商允许较大的描述，仍须遵守整帧上限。"""
        viewer = ControlCodec(_BINDING, self.grant, True, watch=True)
        source = ControlCodec(_BINDING, self.grant, False, watch=True)
        with self.assertRaisesRegex(DirectError, "oversize"):
            viewer.encode(self.grant.action, {"data": "x" * 16384})
        with self.assertRaisesRegex(DirectError, "oversize"):
            viewer.encode("video.open", {"sdp": "x" * 65536})
        offer = viewer.encode("video.open", {"sdp": "x" * 16384})
        with self.assertRaisesRegex(DirectError, "oversize"):
            source.decode(offer + "x" * 65536)
        with self.assertRaises(DirectError):
            source.decode(_change(offer, op="video.start"))
        self.assertEqual(source.decode(offer).seq, 1)


class HeartbeatTests(unittest.TestCase):
    """以可控单调时间验证 15 秒节拍、连续三次漏答和当期挑战的唯一核销。"""

    def test_three_consecutive_misses(self) -> None:
        """重复调用不额外计次，连续三个完整周期未获确认才判定失联。"""
        heart = Heartbeat()
        for seq, now in enumerate((0, 15, 30), start=1):
            self.assertIsNotNone(heart.tick(now, seq))
            self.assertIsNone(heart.tick(now + 14.999, seq + 1))
        with self.assertRaisesRegex(DirectError, "heartbeat"):
            heart.tick(45, 4)

    def test_suspended_loop(self) -> None:
        """恢复时按流逝周期补计漏答，挂起前刚确认过也不能无限保活。"""
        for confirmed in (False, True):
            heart = Heartbeat()
            token = heart.tick(100, 1)
            assert token is not None
            if confirmed:
                heart.accept(1, token, 101)
            with (
                self.subTest(confirmed=confirmed),
                self.assertRaisesRegex(DirectError, "heartbeat"),
            ):
                heart.tick(160 if confirmed else 145, 2)

    def test_ack_must_match_once(self) -> None:
        """错序号、错随机数和重复确认均不能核销挑战或增加成功计数。"""
        heart = Heartbeat()
        token = heart.tick(0, 7)
        assert token is not None
        for reply, challenge in ((6, token), (7, token + "0")):
            with self.assertRaisesRegex(DirectError, "heartbeat"):
                heart.accept(reply, challenge, 1)
        self.assertEqual(heart.verified, 0)
        heart.accept(7, token, 2)
        with self.assertRaisesRegex(DirectError, "heartbeat"):
            heart.accept(7, token, 3)
        self.assertEqual(heart.verified, 1)

    def test_old_challenge_and_recovery(self) -> None:
        """到期确认无效，只有当前挑战的正确应答才能清零之前的连续漏答。"""
        heart = Heartbeat()
        first = heart.tick(0, 1)
        assert first is not None
        with self.assertRaisesRegex(DirectError, "heartbeat"):
            heart.accept(1, first, 15)
        current = heart.tick(30, 5)
        assert current is not None
        with self.assertRaisesRegex(DirectError, "heartbeat"):
            heart.accept(1, first, 31)
        heart.accept(5, current, 31)
        self.assertIsNotNone(heart.tick(45, 6))
        self.assertEqual(heart.verified, 1)
