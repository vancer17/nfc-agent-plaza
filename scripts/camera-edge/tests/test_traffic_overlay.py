"""分析标线与播放时钟验收。仅走临时私有套接字、合成图和内存媒体出口。"""

import asyncio
import io
import json
import sqlite3
import time
import unittest
from collections.abc import AsyncGenerator
from contextlib import closing
from dataclasses import replace
from fractions import Fraction
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Thread
from unittest.mock import Mock, patch

if find_spec("aiortc") is None or find_spec("trackers") is None:
    raise unittest.SkipTest("分析叠加验收需要完整监控运行时")

import av
import cv2
import numpy as np
from aiortc import RTCConfiguration, RTCDtlsTransport, RTCPeerConnection, RTCRtpSender
from aiortc.codecs import CODECS
from aiortc.rtcrtpparameters import RTCRtpSendParameters
from aiortc.rtp import RtpPacket, is_rtcp
from websockets.asyncio.server import ServerConnection

from camera_edge.client import NativeFrame, native_frames
from camera_edge.config import _publish, read_private
from camera_edge.decoder import MAX_AGE_NS
from monitor.access import Access
from monitor.bridge import Bridge, Reply
from monitor.live import Gateway, Session
from monitor.rtc import _close_peer, _Packets
from monitor.timing import Playback
from monitor.video import CLOCK, Encoder, Viewer
from tests.test_native import native_fixture
from tests.test_traffic_access import account_scope
from tests.test_traffic_monitor import _SCOPE, _setup, _Source
from tests.test_traffic_video import _focus, _frame, _plan
from traffic.analysis import LiveAnalysis, serve_analysis
from traffic.config import parse_plan
from traffic.inference import mask
from traffic.types import Track

_VIEWER = {"control": "page", "stream": "slot", "proof": "a" * 64}  # 仅在本机临时连接使用。
_ONE = Track(42, (136., 80., 408., 240.), .9)  # 无遮挡的合成框。
_BOXES = [[.25, .25, .75, .75, 43]]  # 归一化坐标及单镜轨迹号加一。


class RtcShutdownTests(unittest.IsolatedAsyncioTestCase):
    """真实 aiortc 关闭中插入窗口任务取消，不需要协商、联网或读取机位。"""

    async def test_cancel_during_shared_peer_close(self) -> None:
        """库已启动关闭时，关窗和服务停止不能取消共享的关闭结果或提前结束清理。"""
        peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
        transceiver = peer.addTransceiver("video")
        started, joined, release = asyncio.Event(), asyncio.Event(), asyncio.Event()
        stop, close = transceiver.stop, peer.close

        async def pause_stop() -> None:
            """在真实连接已创建关闭凭据、尚未完成传输清理时暂停。"""
            started.set()
            await release.wait()
            await stop()

        async def join_close() -> None:
            """标记业务清理已进入同一连接的第二次关闭等待。"""
            joined.set()
            await close()

        with patch.object(transceiver, "stop", pause_stop), patch.object(peer, "close", join_close):
            owner = asyncio.create_task(close())
            await asyncio.wait_for(started.wait(), 1)
            window = asyncio.create_task(_close_peer(peer))
            try:
                await asyncio.wait_for(joined.wait(), 1)
                for _ in range(2):
                    window.cancel()
                    await asyncio.sleep(0)
                    self.assertFalse(window.done())
            finally:
                release.set()
                results = await asyncio.gather(owner, window, return_exceptions=True)
        self.assertIsNone(results[0])
        self.assertIsInstance(results[1], asyncio.CancelledError)
        self.assertEqual(peer.connectionState, "closed")
        await asyncio.wait_for(peer.close(), 1)


class OverlayTests(unittest.IsolatedAsyncioTestCase):
    """用合成 P0 设备、真实 P1 订阅与监控桥校对交付条件。"""

    def setUp(self) -> None:
        """定义一个已启用门线和分区的机位，第二路只登记在分析计划。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        config = _setup(self.root)
        doc = read_private(config)
        channels = doc["channels"]
        assert isinstance(channels, list)
        outside = [[.2, 0], [.45, 0], [.45, 1], [.2, 1]]
        inside = [[.55, 0], [1, 0], [1, 1], [.55, 1]]
        channels[0].update(door={"key": "gate", "line": [[.5, .2], [.5, .8]],
                                 "outside": outside, "inside": inside},
                           zones=[{"key": "seat", "polygon": inside}])
        _publish(config, doc, True)
        self.bridge = Bridge(config, self.root, self.root / "test.sqlite", ["a"])
        self.channel = self.bridge.plan.channels["a"]
        self.edge = self.enterContext(_Source(self.root))
        thread = Thread(target=self.edge.serve_forever, args=(.01,))
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.edge.shutdown)
        self.live = LiveAnalysis(self.bridge.plan, home=self.root)
        self.enterContext(serve_analysis(self.root, self.live, self.bridge.authorized))

    def _request(self, op: str, **extra: str) -> Reply:
        """与工作台走相同的机位、授权和修订检查。

        :param op: 监控桥操作。
        :param extra: 该操作的补充字段。
        :returns: 真实监控桥的响应。
        """
        data = dict(_SCOPE, op=op, channel="a", version=self.channel.version)
        return self.bridge.respond(json.dumps(dict(data, **extra)).encode())

    def _publish(self, seq: int, *, epoch: str = "only", tracks: tuple[Track, ...] = (_ONE,)) -> None:
        """在与监控桥相同的合成机位上写入本次观测，额外添加一个被遮挡的框。

        :param seq: 本次抽帧序号。
        :param epoch: 受控来源代次。
        :param tracks: 视野中在隐私区外的轨迹。空元组表示无可见目标。
        """
        self.edge.seq = seq
        sample = self.bridge._latest(self.channel)
        assert sample is not None
        self.live.publish(replace(sample, epoch=epoch), mask(self.channel, sample.pixels),
                          [*tracks, Track(7, (1., 2., 70., 100.), .99)], segment=f"{epoch}:review:1")

    def _evidence(self, pts: Fraction) -> dict[str, object]:
        """预期协议必须包含精确源时钟、隔离代次和同帧证据，不仅检查框。"""
        return {"analysisVersion": 2, "tracking": {"segment": "only:review:1",
                "source": {"num": str(pts.numerator), "den": pts.denominator},
                "observations": [{"id": 43, "evidence": "strong"}]}}

    def test_active_geometry_and_scope(self) -> None:
        """只交付当前生效几何，隐私区、设备来源、内部统计标识和草稿均不透传。"""
        reply = self._request("overlay")
        shape = reply.meta["overlay"]
        assert isinstance(shape, dict)
        self.assertEqual(set(shape), {"version", "door", "zones"})
        self.assertEqual(shape["version"], self.channel.version)
        self.assertEqual(shape["zones"], [{"key": "seat", "polygon": self.channel.zones[0].polygon}])
        door = self.channel.door
        assert door is not None
        self.assertEqual(shape["door"], {"line": door.line, "inside": door.inside, "outside": door.outside})
        self.assertEqual(reply.jpeg, b"")
        for op, fields in (("overlay", {}), ("analysis", {"after": ""}), ("tracks", _VIEWER)):
            with self.subTest(op=op):
                self.assertEqual(self._request(op, **fields, channel="b").meta["reason"], "denied")
                self.assertEqual(self._request(op, **fields, shop="other").meta["reason"], "denied")
                self.assertEqual(self._request(op, **fields, version="old").meta["reason"], "changed")
                self.assertEqual(self._request(op, **fields, draft="1").meta["reason"], "invalid")
        self.bridge.config.unlink()
        self.assertEqual(self._request("overlay").meta["reason"], "denied")
        self.assertEqual(self._request("analysis", after="").meta["reason"], "denied")

    def test_same_frame_and_stale_source(self) -> None:
        """即使 P0 已前进，JPEG 和框也来自同一帧。遮挡、切代、机位失效及排队过期均收紧交付。"""
        waiting = self._request("analysis", after="")
        self.assertTrue(waiting.jpeg)
        self.assertNotIn("boxes", waiting.meta)
        self._publish(35)
        self.edge.seq = 36
        self.edge.images["a"] = bytes(len(self.edge.images["a"]))
        reply = self._request("analysis", after="")
        self.assertEqual((reply.meta["cursor"], reply.meta["boxes"]), ("only.35", _BOXES))
        frame = cv2.imdecode(np.frombuffer(reply.jpeg, np.uint8), cv2.IMREAD_COLOR)
        assert frame is not None
        self.assertLess(frame[:, :80].max(), 8)
        self.assertGreater(frame[:, 200:].mean(), 80)
        self.assertEqual(self._request("analysis", after="only.35").meta["reason"], "unchanged")
        self.assertNotIn("boxes", self._request("frame", after="").meta)
        late = replace(reply, received_ns=time.monotonic_ns() - MAX_AGE_NS - 1)
        self.assertEqual(json.loads(late.wire()), {"ok": False, "reason": "unavailable"})
        self._publish(37, epoch="next")
        self.assertNotIn("boxes", self._request("analysis", after="").meta)
        self.edge.source = "changed-"
        self.assertEqual(self._request("analysis", after="").meta["reason"], "unavailable")
        self.edge.source = "source-"
        self.edge.online = False
        self.assertEqual(self._request("analysis", after="").meta["reason"], "unavailable")

    def test_session_clock_boundaries(self) -> None:
        """不同窗口、浏览器和代次不能复用时钟。相邻一刻也不能猜测匹配。"""
        clock = Playback(False)
        clock.epoch = "only"
        key = ("page", "slot", _VIEWER["proof"], "a")
        with self.bridge.timelines.bind(key, clock):
            self.assertEqual(self._request("tracks", **_VIEWER).meta["reason"], "unchanged")
            self._publish(35)
            now = time.monotonic_ns()
            clock.sent(Fraction(7), 87, now - MAX_AGE_NS - 1)
            clock.sent(Fraction(7) + CLOCK, 88, now)
            self.assertEqual(self._request("tracks", **_VIEWER).meta["reason"], "unchanged")
            clock.sent(Fraction(7), 89, now)
            expected = {"ok": True, "mode": "rtc", "windowMs": 250, "stamp": 89, "boxes": _BOXES,
                        **self._evidence(Fraction(7))}
            self.assertEqual(self._request("tracks", **_VIEWER).meta, expected)
            for field in _VIEWER:
                self.assertEqual(self._request("tracks", **{**_VIEWER, field: "other"}).meta["reason"], "unchanged")
            clock.epoch = "new"
            self.assertEqual(self._request("tracks", **_VIEWER).meta["reason"], "unchanged")
        self.assertFalse(self.bridge.timelines.playing)
        self.assertEqual(self._request("tracks", **_VIEWER).meta["reason"], "unchanged")

    async def test_rtp_packets_match_transport(self) -> None:
        """真实 aiortc 分片并随机分配 RTP 时间。只替换发送口，验证到达传输层的包及禁发反例。"""
        codec = next(item for item in CODECS["video"] if item.mimeType.lower() == "video/h264")
        for enabled in (True, False):
            viewer = Viewer(False, _focus)
            viewer.clock.epoch = "only"
            with closing(Encoder(parse_plan(_plan()).channels["a"])) as encoder:
                for ms in (7000, 7200, 7400):
                    viewer.push(encoder.encode(_frame(ms))[0])
            viewer.queue.put_nowait(None)  # 让 RTCRtpSender 消费完队列后正常结束。
            done = asyncio.Event()
            packets = _Packets(viewer, _focus, done)
            transport = Mock(spec=RTCDtlsTransport)
            sender = RTCRtpSender(packets, transport)
            packets.sender = sender
            sender._enabled = enabled
            try:
                await sender.send(RTCRtpSendParameters(codecs=[codec]))
                await asyncio.wait_for(done.wait(), 1)
                sent = [RtpPacket.parse(call.args[0]) for call in transport._send_rtp.await_args_list
                        if not is_rtcp(call.args[0])]
                stamps = [packet.timestamp for packet in sent if packet.marker]
                self.assertEqual(len(stamps), 3 if enabled else 0)
                with self.bridge.timelines.bind(("page", "slot", _VIEWER["proof"], "a"), viewer.clock):
                    self._request("tracks", **_VIEWER)
                    for i in range(3):
                        self._publish(35 + i)
                        reply = self._request("tracks", **_VIEWER)
                        if enabled:
                            self.assertEqual(reply.meta, {"ok": True, "mode": "rtc", "windowMs": 250, "stamp": stamps[i],
                                                          "boxes": _BOXES, **self._evidence(Fraction(35 + i, 5))})
                        else:
                            self.assertEqual(reply.meta["reason"], "unchanged")
            finally:
                await sender.stop()

    async def test_streamed_boxes_bound_to_playback(self) -> None:
        """真实分析快照经播放时钟推送，缺权不订阅，撤权取消，重复读取不重发。"""
        origin = "http://127.0.0.1:37891"
        proof = _VIEWER["proof"]
        access = Access(self.bridge, self.root / "monitor.sock", self.root, origin)
        gateway = Gateway(access)
        self.addAsyncCleanup(gateway.close)
        db = self.root / "monitor.sqlite"
        conn = self.enterContext(closing(sqlite3.connect(db)))
        db.chmod(0o600)
        account_scope(conn, proof, origin, access.path, int(time.time()))
        _, ticket = access.local(json.dumps(dict(_SCOPE, op="ticket", proof=proof, store="store")).encode())
        assert ticket is not None
        session = Session(Mock(spec=ServerConnection), access.redeem(proof, ticket.meta["ticket"]))
        gateway.sessions[session.key] = session
        request = {"op": "tracks", "id": "layer", "channel": "a", "version": self.channel.version, "stream": "slot"}
        with self.assertRaises(PermissionError):
            await gateway._request(session, request)
        with conn:
            conn.execute("UPDATE monitor_previews SET binding=json_set(binding,'$.analyze',json('true'))")
        _, current = access.local(json.dumps(dict(_SCOPE, op="ticket", proof=proof, store="store")).encode())
        assert current is not None
        session.grant = access.redeem(proof, current.meta["ticket"])
        messages: asyncio.Queue[str] = asyncio.Queue()
        sender = Mock(spec=ServerConnection)
        sender.send.side_effect = messages.put
        session.ws = sender
        clock = Playback(False)
        clock.epoch = "only"
        with self.bridge.timelines.bind((session.key, "slot", proof, "a"), clock):
            await gateway._request(session, request)
            self.live.read("a", "only", False)
            self._publish(35)
            await asyncio.sleep(.07)
            self.assertTrue(messages.empty())
            clock.sent(Fraction(7), 12345, time.monotonic_ns())
            result = json.loads(await asyncio.wait_for(messages.get(), 1))
            self.assertEqual(result["op"], "tracks")
            self.assertEqual(result["id"], "layer")
            packet = result["tracks"]
            self.assertLess(packet.pop("ageMs"), 1000)
            self.assertEqual(packet, {"mode": "rtc", "stamp": 12345, "boxes": _BOXES, "windowMs": 250,
                                      **self._evidence(Fraction(7))})
            # 媒体继续播放但暂时没有新的分析，不能从旧观测合成新帧。
            clock.sent(Fraction(141, 20), 16845, time.monotonic_ns())
            self._publish(36)
            # 7.2 秒对应的原帧被限帧跳过。相邻一刻也不能借用。
            clock.sent(Fraction(36, 5) + CLOCK, 30346, time.monotonic_ns())
            self.assertIsNone(json.loads(await asyncio.wait_for(messages.get(), 1))["tracks"])
            # 同帧空场仍是有效实测，和失效通知不同。隐私区内的轨迹不恢复。
            clock.sent(Fraction(37, 5), 48345, time.monotonic_ns())
            self._publish(37, tracks=())
            empty = json.loads(await asyncio.wait_for(messages.get(), 1))["tracks"]
            self.assertEqual((empty["stamp"], empty["boxes"]), (48345, []))
            self._publish(38)
            clock.sent(Fraction(38, 5), 66345, time.monotonic_ns())
            resumed = json.loads(await asyncio.wait_for(messages.get(), 1))["tracks"]
            self.assertEqual((resumed["stamp"], resumed["boxes"]), (66345, _BOXES))
            gateway._next_metrics = 0
            with self.assertLogs("monitor.live", "INFO") as events:
                await gateway.poll()
            totals = json.loads(events.records[0].getMessage().split(" ", 1)[1])
            self.assertEqual(totals, {"a": {"measured": 3, "unmapped": 1, "unavailable": 1}})
            self.live.cut("a")
            self.assertIsNone(json.loads(await asyncio.wait_for(messages.get(), 1))["tracks"])
            await gateway._request(session, {"op": "close", "id": "layer"})
            await gateway._request(session, dict(request, id="resume"))
            self.assertEqual(session.tracking, {"resume": "slot"})
            with conn:
                conn.execute("UPDATE monitor_previews SET binding=json_remove(binding,'$.analyze')")
            await gateway.revoke()
            self.assertTrue(session.closed)
            self.assertFalse(session.tracking)

    async def test_mse_playback_and_revoke(self) -> None:
        """真实本机 I420 订阅、H.264 编码、fMP4 解码及工作台授权撤销，核对媒体时间而非发送顺序。"""
        origin = "http://127.0.0.1:37891"
        proof = _VIEWER["proof"]
        access = Access(self.bridge, self.root / "monitor.sock", self.root, origin)
        gateway = Gateway(access)
        self.addAsyncCleanup(gateway.close)
        db = self.root / "monitor.sqlite"
        conn = self.enterContext(closing(sqlite3.connect(db)))
        db.chmod(0o600)
        account_scope(conn, proof, origin, access.path, int(time.time()))
        _, ticket = access.local(json.dumps(dict(_SCOPE, op="ticket", proof=proof, store="store")).encode())
        assert ticket is not None
        session = Session(Mock(spec=ServerConnection), access.redeem(proof, ticket.meta["ticket"]))
        gateway.sessions[session.key] = session
        received: list[bytes] = []
        ready = asyncio.Event()
        source: list[Fraction] = []

        async def observe(runtime: Path, key: str, device: str, size: tuple[int, int]) -> AsyncGenerator[NativeFrame]:
            """记录编码器收到的实际源 PTS，以独立于时钟索引的方式核对解码结果。

            :param runtime: 私有测试目录。
            :param key: 机位标识。
            :param device: 合成设备来源标识。
            :param size: 本次授权的画幅。
            :yields: 实际收到的合成原画幅。
            """
            async for frame in native_frames(runtime, key, device, size):
                source.append(frame.pts * frame.time_base)
                yield frame

        async def collect(data: bytes | str) -> None:
            """只拦截最终媒体出口。保留初始化段和前两片供真实解码。

            :param data: 监控网关准备发送的媒体消息。
            """
            if isinstance(data, bytes):
                received.append(data)
                if len(received) == 3:
                    ready.set()

        media = Mock(spec=ServerConnection)
        media.send.side_effect = collect
        target = {"op": "media", "channel": "a", "id": "slot", "control": session.key, "version": self.channel.version}
        query = dict(_VIEWER, control=session.key)
        with patch("monitor.video.native_frames", observe):
            async with asyncio.timeout(5), native_fixture(self.root, channels=("a",), fps=5):
                with self.assertRaises(PermissionError):
                    await gateway._request(session, dict(target, channel="b"), media)
                subscription = asyncio.create_task(gateway._request(session, target, media))
                await ready.wait()
                self.assertEqual(self._request("tracks", **query).meta["reason"], "unchanged")
                self.assertGreaterEqual(len(source), 3)
                for stamp in source[:2]:
                    self.assertEqual((stamp * 5).denominator, 1)
                    self._publish(int(stamp * 5))
                    reply = self._request("tracks", **query)
                    tick = int((stamp - source[0]) / CLOCK)
                    self.assertEqual(reply.meta, {"ok": True, "mode": "mse", "windowMs": 250, "stamp": tick,
                                                  "boxes": _BOXES, **self._evidence(stamp)})
                    self.assertFalse(reply.jpeg)
                with conn:
                    conn.execute("DELETE FROM account_sessions")
                await gateway.revoke()
                await subscription
                self.assertTrue(session.closed)
                self.assertFalse(self.bridge.timelines.playing)
                self.assertEqual(self._request("tracks", **query).meta["reason"], "unchanged")
                await asyncio.gather(*gateway.hub.workers)
        with av.open(io.BytesIO(b"".join(received[:3])), "r", format="mp4") as container:
            frames = list(container.decode(video=0))
            self.assertEqual(len(frames), 2)
            for frame, stamp in zip(frames, source[:2], strict=True):
                assert frame.pts is not None and frame.time_base is not None
                self.assertEqual(frame.pts * frame.time_base, stamp - source[0])
