"""M6 单连接调度的离线边界。只替换网络会话，保留真实 Paho 消息、路由、时钟和队列。"""

import secrets
import unittest
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from threading import Event
from unittest.mock import call, patch

from paho.mqtt.client import MQTTMessage
from paho.mqtt.packettypes import PacketTypes
from paho.mqtt.properties import Properties

from plaza_mqtt import Account, Failure, Multiplex, Receipt, Route, Signal

_properties: Callable[[int], Properties] = Properties


class MultiplexTests(unittest.TestCase):
    """用合成的密文外形测试传输边界，完整验签由隔离联调检查。"""

    def setUp(self) -> None:
        """准备独立来源和标签，默认模拟各请求收到正确的单个回执。"""
        self.account = Account(secrets.token_hex(11), secrets.token_hex(16))
        self.aggregate = f"plaza/v1/+/{self.account.username}/+"
        self.packets = [
            Signal(
                secrets.token_hex(11),
                self.account.username,
                secrets.token_hex(16),
                secrets.token_hex(16),
                b"e30.." + b"A" * 16 + b".AQID." + b"B" * 22,
            )
            for _ in range(51)
        ]
        self.factory = self.enterContext(
            patch("plaza_mqtt.multiplex.Session", autospec=True)
        )
        self.broker = self.factory.return_value
        self.broker.active = True
        self.broker.released = True
        self.broker.connect.return_value = Receipt("connect", 0)
        self.broker.subscribe.return_value = Receipt("subscribe", 1)
        self.broker.unsubscribe.return_value = Receipt("unsubscribe", 0)
        self.broker.publish.return_value = Receipt("publish", 0)

    def _link(self, *, aggregate: bool = True) -> Multiplex:
        """保留当前连接的收件回调。

        :param aggregate: 是否启用聚合试验。
        :return: 已获得 CONNACK 的客户端。
        """
        link = self.enterContext(
            Multiplex(Route(Path("unused")), self.account, aggregate_allowed=aggregate)
        )
        self.push: Callable[[MQTTMessage], None] = self.factory.call_args.kwargs[
            "on_signal"
        ]
        return link

    def _routes(self, count: int, start: int = 0) -> dict[str, str]:
        """选出本次允许的关系。

        :param count: 待办关系数。
        :param start: 第一条关系的位置。
        """
        return {p.tag: p.sender for p in self.packets[start : start + count]}

    def _deliver(
        self, packet: Signal, *, expiry: int = 30, retained: bool = False
    ) -> None:
        """模拟 QoS 1 投递，响应主题只能由合法反向路径构造。

        :param packet: 合成的入站消息。
        :param expiry: 剩余有效秒数。
        :param retained: 是否为禁止的保留消息。
        """
        message = MQTTMessage(topic=packet.topic.encode())
        message.qos = 1
        message.retain = retained
        message.payload = packet.ciphertext
        props = _properties(PacketTypes.PUBLISH)
        props.MessageExpiryInterval = expiry
        props.CorrelationData = bytes.fromhex(packet.request_id)
        props.ResponseTopic = packet.response_topic
        message.properties = props
        self.push(message)

    def test_expand_narrow_and_retire(self) -> None:
        """八到九先扩再退，五十到八先逐一订阅再退聚合，全程只用一个连接。"""
        link = self._link()
        exact = sorted(p.topic for p in self.packets[:8])
        link.configure(self._routes(8))
        link.configure(self._routes(9))
        link.configure(self._routes(50))
        link.configure(self._routes(8))
        link.configure({})
        self.assertEqual(
            self.broker.method_calls,
            [
                call.connect(),
                *(call.subscribe(t) for t in exact),
                call.subscribe(self.aggregate),
                *(call.unsubscribe(t) for t in exact),
                *(call.subscribe(t) for t in exact),
                call.unsubscribe(self.aggregate),
                *(call.unsubscribe(t) for t in exact),
            ],
        )
        counts = link.stats()
        self.assertEqual(counts["peak_subscriptions"], 9)
        self.assertEqual((counts["expands"], counts["narrows"]), (1, 1))

    def test_disjoint_batches_fit_one_spare(self) -> None:
        """两组八条关系全替换，首个新增须先获准，所有旧位置最终释放。"""
        link = self._link(aggregate=False)
        link.configure(self._routes(8))
        link.configure(self._routes(8, 8))
        self.assertEqual(self.broker.method_calls[9][0], "subscribe")
        self.assertEqual(link.stats()["peak_subscriptions"], 9)
        self.assertEqual(self.broker.unsubscribe.call_count, 8)
        self._deliver(self.packets[0])
        self._deliver(self.packets[8])
        self.assertEqual(link.receive(0), self.packets[8])
        self.assertEqual(link.stats()["rejected"], 1)

    def test_aggregate_requires_explicit_opt_in(self) -> None:
        """未批准聚合时拒绝第九条关系，绝不自动创建通配收件箱。"""
        link = self._link(aggregate=False)
        with self.assertRaisesRegex(Failure, "subscription_limit"):
            link.configure(self._routes(9))
        self.broker.subscribe.assert_not_called()
        self.assertTrue(link.released)

    def test_local_limits_fail_closed(self) -> None:
        """即使开启聚合，也禁止超量、本机自投及用户提供的通配符。"""
        sample = self.packets[0]
        for routes in (
            self._routes(51),
            {sample.tag: "+"},
            {"#": sample.sender},
            {sample.tag: self.account.username},
        ):
            link = self._link()
            with self.assertRaises(Failure):
                link.configure(routes)
            self.assertTrue(link.released)
        self.broker.subscribe.assert_not_called()

    def test_queued_first_packet_waits_for_new_subscriptions(self) -> None:
        """SUBACK 尚未到达时可入队但不可交付，重叠消息跨切换只交付一次。"""
        link = self._link()
        link.configure(self._routes(8))
        started = Event()
        release = Event()

        def subscribe(topic: str) -> Receipt:
            """等接收端完成确认前的断言。

            :param topic: 新的聚合过滤器。
            """
            self.assertEqual(topic, self.aggregate)
            started.set()
            self.assertTrue(release.wait(2))
            return Receipt("subscribe", 1)

        self.broker.subscribe.side_effect = subscribe
        with ThreadPoolExecutor(max_workers=1) as worker:
            switching = worker.submit(link.configure, self._routes(9))
            try:
                self.assertTrue(started.wait(2))
                self._deliver(self.packets[8])
                self._deliver(self.packets[0])
                with self.assertRaisesRegex(Failure, "timeout_signal"):
                    link.receive(0)
                self.broker.unsubscribe.assert_not_called()
            finally:
                release.set()
            switching.result(timeout=2)
        self.broker.subscribe.side_effect = None
        self._deliver(self.packets[0])
        self.assertEqual(link.receive(0), self.packets[8])
        link.configure(self._routes(8))
        self.assertEqual(link.receive(0), self.packets[0])
        self._deliver(self.packets[0])
        self.assertEqual(link.stats()["duplicates"], 2)
        with self.assertRaisesRegex(Failure, "timeout_signal"):
            link.receive(0)

    def test_denied_filter_cannot_leak_a_queued_packet(self) -> None:
        """退订失败必须关闭旧聚合，重试取件也不能读出缓存。"""
        link = self._link()
        link.configure(self._routes(9))
        self._deliver(self.packets[0])
        self.broker.unsubscribe.return_value = Receipt("unsubscribe", 135)
        with self.assertRaisesRegex(Failure, "signal_unsubscribe"):
            link.configure(self._routes(8))
        self.assertTrue(link.released)
        with self.assertRaisesRegex(Failure, "signal_disconnected"):
            link.receive(0)
        self.assertEqual(link.stats()["narrows"], 0)

    def test_denied_suback_does_not_retire_old_filters_first(self) -> None:
        """禁止未拿到新 SUBACK 就退旧订阅，失败时整条短连接退出。"""
        link = self._link()
        link.configure(self._routes(8))
        self.broker.subscribe.return_value = Receipt("subscribe", 135)
        with self.assertRaisesRegex(Failure, "signal_subscribe_denied"):
            link.configure(self._routes(9))
        self.broker.unsubscribe.assert_not_called()
        self.assertTrue(link.released)

    def test_route_validation_precedes_deduplication(self) -> None:
        """错向、混用标签、错误时效、保留和重复消息均计流量，不挤掉合法首包。"""
        link = self._link()
        link.configure(self._routes(9))
        sample, other = self.packets[:2]
        self._deliver(replace(sample, sender=other.sender))
        self._deliver(replace(sample, recipient=other.sender))
        self._deliver(replace(sample, tag=self.packets[9].tag))
        self._deliver(sample, expiry=0)
        self._deliver(sample, retained=True)
        forged = replace(sample, ciphertext=sample.ciphertext.replace(b"AQID", b"AQIA"))
        self._deliver(forged)
        self._deliver(forged)
        self._deliver(sample)
        self.assertEqual(link.receive(0), forged)
        self.assertEqual(link.receive(0), sample)
        counts = link.stats()
        self.assertEqual(counts["received_count"], 8)
        self.assertEqual(counts["received_bytes"], 8 * len(sample.ciphertext))
        self.assertEqual((counts["rejected"], counts["duplicates"]), (5, 1))

    def test_per_relation_queue_and_round_robin(self) -> None:
        """同一来源突发占满自己的窗口，其他四十九个来源各有一次先行机会。"""
        link = self._link()
        link.configure(self._routes(50))
        first = self.packets[0]
        with patch("plaza_mqtt.multiplex.monotonic", return_value=10):
            self._deliver(first)
            for _ in range(11):
                self._deliver(replace(first, request_id=secrets.token_hex(16)))
            for packet in self.packets[1:50]:
                self._deliver(packet)
            self.assertEqual([link.receive(0) for _ in range(50)], self.packets[:50])
            self._deliver(replace(first, request_id=secrets.token_hex(16)))
            self.assertEqual(link.stats()["rejected"], 5)
            for _ in range(7):
                self.assertEqual(link.receive(0).sender, first.sender)
            with self.assertRaisesRegex(Failure, "timeout_signal"):
                link.receive(0)

    def test_removed_and_expired_messages_are_discarded(self) -> None:
        """聚合保持不变时也要同步清理已撤销关系，队列时效独立检查。"""
        link = self._link()
        link.configure(self._routes(50))
        with patch("plaza_mqtt.multiplex.monotonic", return_value=1):
            self._deliver(self.packets[0])
            self._deliver(self.packets[1], expiry=1)
            link.configure(self._routes(49, 1))
            link.configure(self._routes(50))
        with (
            patch("plaza_mqtt.multiplex.monotonic", return_value=2),
            self.assertRaisesRegex(Failure, "timeout_signal"),
        ):
            link.receive(0)
        self.assertEqual(link.stats()["rejected"], 2)

    def test_expired_queue_cannot_displace_next_window(self) -> None:
        """同一关系上个窗口的待取消息全部到期后，下一条合法消息仍可入队。"""
        link = self._link()
        link.configure(self._routes(1))
        sample = self.packets[0]
        with patch("plaza_mqtt.multiplex.monotonic", return_value=1) as clock:
            for _ in range(8):
                self._deliver(
                    replace(sample, request_id=secrets.token_hex(16)), expiry=1
                )
            clock.return_value = 2
            self._deliver(sample)
            self.assertEqual(link.receive(0), sample)
            self.assertEqual(link.stats()["rejected"], 8)

    def test_sdp_envelope_limits_and_shared_publish_budget(self) -> None:
        """允许完整协商的密文预算，跨路由和订阅变更仍共享每秒八条上限。"""
        link = self._link()
        link.configure(self._routes(9))
        sample = self.packets[0]
        large = replace(
            sample, ciphertext=sample.ciphertext.replace(b"AQID", b"A" * 20000)
        )
        oversize = replace(large, ciphertext=large.ciphertext.replace(b"A", b"AAAA"))
        self._deliver(oversize)
        self._deliver(large)
        self.assertEqual(link.receive(0), large)
        self.assertEqual(link.stats()["rejected"], 1)
        outbound = replace(large, sender=sample.recipient, recipient=sample.sender)
        for packet in (
            replace(outbound, ciphertext=oversize.ciphertext),
            sample,
            replace(outbound, tag=self.packets[1].tag),
        ):
            with self.assertRaisesRegex(Failure, "signal_route"):
                link.send(packet)
        self.broker.publish.assert_not_called()
        with patch("plaza_mqtt.multiplex.monotonic", return_value=1):
            link.send(outbound)
            for peer in self.packets[1:8]:
                link.send(replace(outbound, tag=peer.tag, recipient=peer.sender))
            link.configure(self._routes(8))
            with self.assertRaisesRegex(Failure, "signal_send_rate"):
                link.send(outbound)
        with patch("plaza_mqtt.multiplex.monotonic", return_value=2):
            link.send(outbound)
        counts = link.stats()
        self.assertEqual(counts["sent_count"], 9)
        self.assertEqual(counts["sent_bytes"], 9 * len(large.ciphertext))
        self.assertEqual(counts["peak_publish"], 8)

    def test_connection_minutes_freeze_after_close(self) -> None:
        """成功的短连接至少计一分钟，超过边界独立向上取整，关闭后不继续累计。"""
        with patch("plaza_mqtt.multiplex.monotonic", return_value=10) as clock:
            with Multiplex(Route(Path("unused")), self.account) as link:
                self.assertEqual(link.stats()["minutes"], 1)
                clock.return_value = 70
                self.assertEqual(link.stats()["minutes"], 1)
                clock.return_value = 70.5
            clock.return_value = 200
            self.assertEqual(link.stats()["minutes"], 2)
            self.assertEqual(link.stats()["connected_ms"], 60500)
