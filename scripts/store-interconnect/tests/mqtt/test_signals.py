"""M2 MQTT 5 信令路由和接收边界。只模拟协议回执，不读取真实密钥、不发起网络请求。"""

import secrets
import unittest
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

from paho.mqtt.client import MQTTMessage
from paho.mqtt.packettypes import PacketTypes
from paho.mqtt.properties import Properties

from plaza_mqtt import Account, Failure, Receipt, Route, Signal, SignalSession

_properties: Callable[[int], Properties] = Properties


class SignalTests(unittest.TestCase):
    """以合成的 compact JWE 外形检验路由，不代表密码学验证通过。"""

    def setUp(self) -> None:
        """替换网络边界，保留原始收件回调、超时和入站检查。"""
        self.a, self.b, self.c = (secrets.token_hex(11) for _ in range(3))
        self.tag = secrets.token_hex(16)
        self.request = secrets.token_hex(16)
        self.outbound = Signal(
            self.a,
            self.b,
            self.tag,
            self.request,
            b"e30.." + b"A" * 16 + b".bWVzc2FnZQ." + b"B" * 22,
        )
        self.inbound = replace(self.outbound, sender=self.b, recipient=self.a)
        factory = self.enterContext(patch("plaza_mqtt.signals.Session", autospec=True))
        self.broker = factory.return_value
        self.broker.connect.return_value = Receipt("connect", 0)
        self.broker.subscribe.return_value = Receipt("subscribe", 1)
        self.broker.publish.return_value = Receipt("publish", 0)
        self.broker.active = True
        self.link = self.enterContext(
            SignalSession(Route(Path("unused")), Account(self.a, secrets.token_hex(16)))
        )
        self.push: Callable[[MQTTMessage], None] = factory.call_args.kwargs["on_signal"]

    def _message(self, packet: Signal, *, expiry: int = 30) -> MQTTMessage:
        """以 Paho 实际序列化与解析 MQTT 5 属性。

        :param packet: 当前模拟消息。
        :param expiry: Broker 交付时剩余秒数。
        :return: 交由网络线程回调处理的对象。
        """
        msg = MQTTMessage(topic=packet.topic.encode())
        msg.qos = 1
        msg.payload = packet.ciphertext
        props = _properties(PacketTypes.PUBLISH)
        props.MessageExpiryInterval = expiry
        props.CorrelationData = bytes.fromhex(packet.request_id)
        props.ResponseTopic = packet.response_topic
        pack: Callable[[], bytes] = props.pack
        unpack: Callable[[bytes], tuple[Properties, int]] = _properties(
            PacketTypes.PUBLISH
        ).unpack
        msg.properties, _ = unpack(pack())
        return msg

    def test_suback_before_publish_and_fixed_response(self) -> None:
        """确认订阅必须先成功，响应主题和请求编号只取自当前包。"""
        self.broker.subscribe.return_value = Receipt("subscribe", 135)
        with self.assertRaisesRegex(Failure, "signal_subscribe"):
            self.link.listen(self.tag, self.b)
        with self.assertRaisesRegex(Failure, "signal_route"):
            self.link.send(self.outbound)
        self.broker.publish.assert_not_called()
        self.broker.subscribe.return_value = Receipt("subscribe", 1)
        self.link.listen(self.tag, self.b)
        self.link.send(self.outbound)
        self.broker.publish.assert_called_once_with(
            self.outbound.topic,
            self.outbound.ciphertext,
            response=(self.inbound.topic, bytes.fromhex(self.request)),
        )
        self.broker.publish.return_value = Receipt("publish", 16)
        with self.assertRaisesRegex(Failure, "signal_no_subscribers"):
            self.link.send(self.outbound)
        self.broker.publish.return_value = Receipt("publish", 135)
        with self.assertRaisesRegex(Failure, "signal_publish"):
            self.link.send(self.outbound)

    def test_invitation_narrowing_drops_other_queued_requests(self) -> None:
        """收窄后不重复订阅，丢弃其他申请方的旧排队消息，禁止回退到通配。"""
        self.link.listen(self.tag)
        self.push(self._message(replace(self.inbound, sender=self.c)))
        self.link.listen(self.tag, self.b)
        self.link.listen(self.tag, self.b)
        self.broker.subscribe.assert_called_once_with(f"plaza/v1/+/{self.a}/{self.tag}")
        self.push(self._message(self.inbound))
        self.assertEqual(self.link.receive(0.1), self.inbound)
        for different in (self.c, None):
            with self.assertRaisesRegex(Failure, "signal_conflict"):
                self.link.listen(self.tag, different)
        new_tag = secrets.token_hex(16)
        self.link.listen(new_tag, self.b)
        new_packet = replace(self.inbound, tag=new_tag)
        self.push(self._message(new_packet))
        self.assertEqual(self.link.receive(0.1), new_packet)

    def test_invalid_properties_and_misrouting(self) -> None:
        """丢弃错误端点、标签、反向地址、错误属性、保留消息和错误 QoS。"""
        self.link.listen(self.tag, self.b)
        for packet in (
            replace(self.inbound, recipient=self.c),
            replace(self.inbound, sender=self.c),
            replace(self.inbound, tag=secrets.token_hex(16)),
            replace(self.inbound, tag=""),
            replace(self.inbound, ciphertext=b"unsealed"),
            replace(self.inbound, ciphertext=b"x" * 16385),
        ):
            self.push(self._message(packet))
        for field, value in (
            ("ResponseTopic", self.inbound.topic),
            ("ResponseTopic", "plaza/v1/+/+/+"),
            ("CorrelationData", b"short"),
        ):
            broken = self._message(self.inbound)
            setattr(broken.properties, field, value)
            self.push(broken)
        for expiry in (0, 31):
            self.push(self._message(self.inbound, expiry=expiry))
        retained = self._message(self.inbound)
        retained.retain = True
        self.push(retained)
        wrong_qos = self._message(self.inbound)
        wrong_qos.qos = 0
        self.push(wrong_qos)
        absent = self._message(self.inbound)
        absent.properties = None
        self.push(absent)
        with self.assertRaisesRegex(Failure, "timeout_signal"):
            self.link.receive(0.01)
        self.broker.publish.assert_not_called()

    def test_stale_queued_packet_and_disconnect(self) -> None:
        """队列中的剩余时效按单调时钟消耗，断开时不得交付旧会话的内容。"""
        self.link.listen(self.tag, self.b)
        with patch("plaza_mqtt.signals.monotonic", return_value=-100):
            self.push(self._message(self.inbound, expiry=1))
        with self.assertRaisesRegex(Failure, "timeout_signal"):
            self.link.receive(0.01)
        self.push(self._message(self.inbound))
        self.broker.active = False
        with self.assertRaisesRegex(Failure, "signal_disconnected"):
            self.link.receive()
        with self.assertRaisesRegex(ValueError, "等待"):
            self.link.receive(float("nan"))

    def test_publish_bounds_and_rate(self) -> None:
        """不能利用任意路径、未登记对端、非密文或快速循环向 Broker 发布。"""
        for tag, peer in ((self.tag, "+"), ("#", self.b), (self.tag, self.a)):
            with self.assertRaisesRegex(Failure, "signal_route"):
                self.link.listen(tag, peer)
        self.link.listen(self.tag, self.b)
        for packet in (
            replace(self.outbound, sender=self.c),
            replace(self.outbound, recipient=self.c),
            replace(self.outbound, request_id=""),
            replace(self.outbound, ciphertext=b"plaintext"),
            replace(self.outbound, ciphertext=self.outbound.ciphertext + b"x" * 16384),
        ):
            with self.assertRaisesRegex(Failure, "signal_route"):
                self.link.send(packet)
        self.broker.publish.assert_not_called()
        with patch("plaza_mqtt.signals.monotonic", return_value=1):
            for _ in range(8):
                self.link.send(self.outbound)
            with self.assertRaisesRegex(Failure, "signal_send_rate"):
                self.link.send(self.outbound)
        with patch("plaza_mqtt.signals.monotonic", return_value=2):
            self.link.send(self.outbound)
        self.assertEqual(self.broker.publish.call_count, 9)

    def test_receive_rate_does_not_extend_timeout(self) -> None:
        """瞬态突发超过入站限额时保持有界，不延长调用者等待窗口。"""
        self.link.listen(self.tag)
        for _ in range(18):
            self.push(self._message(self.inbound))
        for _ in range(16):
            self.assertEqual(self.link.receive(0.1), self.inbound)
        with self.assertRaisesRegex(Failure, "timeout_signal"):
            self.link.receive(0.01)
