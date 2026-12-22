"""本机分析长连接验收。使用临时目录、真实 Unix 套接字与合成帧，不依赖摄像头或数据库。"""

import asyncio
import time
import unittest
from contextlib import aclosing
from dataclasses import replace
from fractions import Fraction
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest.mock import patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("分析推送验收需要完整客流环境")

from monitor.observations import Observations
from traffic import stream_analysis
from traffic.analysis import LiveAnalysis, serve_analysis
from traffic.config import parse_plan
from traffic.frames import Sample
from traffic.types import Track

_IMAGE = b"\x01" * (544 * 320 * 3)  # 合成的检测输入。
_TRACK = Track(41, (136., 80., 408., 240.), .8)  # 当前会话内的已确认实测。


class PushTests(unittest.IsolatedAsyncioTestCase):
    """从单帧快照开始，验证持续推送、共享订阅和失效清理。"""

    def setUp(self) -> None:
        """每个用例独立授权两路测试机位。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        start = int(time.time()) - 5
        self.plan = parse_plan({
            "shop": "sample", "gateway": "local", "start": start, "end": start + 600,
            "channels": [{"id": key, "authorized": True, "source_id": "cam-" + key, "size": [1280, 720],
                          "revision": 1, "exclude": []} for key in "ab"],
        })
        self.allowed = Event()
        self.allowed.set()
        self.live = LiveAnalysis(self.plan, home=self.root)

    def sample(self, seq: int, channel: str = "a") -> Sample:
        """合成同代次带时间基的源样本。

        :param seq: 当前序号。
        :param channel: 合成机位。
        :returns: 新收到的分析样本。
        """
        return Sample(channel, "first", seq, Fraction(seq, 5), time.time(), time.monotonic_ns())

    async def test_initial_image_cut_resume_and_revocation(self) -> None:
        """一次请求得到初始快照和后续实测。弱框不补号，清屏、空场和撤权语义不同。"""
        self.enterContext(serve_analysis(self.root, self.live, self.allowed.is_set))
        self.live.read("a", "first", True)
        self.live.publish(self.sample(1), _IMAGE, [_TRACK])
        source = stream_analysis(self.root, self.plan, "a", "first", image=True)
        async with asyncio.timeout(3), aclosing(source):
            first = await anext(source)
            assert first is not None
            self.assertEqual((first.frame.seq, first.frame.pixels), (1, _IMAGE))
            self.assertEqual(first.boxes, ((.25, .25, .75, .75, 42),))
            self.live.publish(self.sample(2), _IMAGE, [replace(_TRACK, score=.48)])
            empty = await anext(source)
            assert empty is not None
            self.assertEqual((empty.frame.seq, empty.boxes), (2, first.boxes))
            assert empty.tracking is not None
            self.assertEqual(empty.tracking["observations"], [{"id": 42, "evidence": "weak"}])
            self.live.cut("a")
            self.assertIsNone(await anext(source))
            self.live.publish(self.sample(3), _IMAGE, [replace(_TRACK, local_id=0)])
            again = await anext(source)
            assert again is not None
            self.assertEqual(again.boxes[0][4], 1)
            self.allowed.clear()
            self.live.publish(self.sample(4), _IMAGE, [_TRACK])
            with self.assertRaises(ConnectionError):
                await anext(source)

    async def test_shared_bounded_slow_viewer(self) -> None:
        """两个窗口一条上游。慢窗口只取最后一帧，不同机位的同序号不能串流。"""
        self.enterContext(serve_analysis(self.root, self.live, self.allowed.is_set))
        bridge = Observations(self.root, self.plan)
        self.addAsyncCleanup(bridge.close)
        async with (asyncio.timeout(4), bridge.watch("a", "first") as fast,
                    bridge.watch("a", "first") as slow, bridge.watch("b", "first") as other):
            self.assertIsNone(await fast.get())
            self.assertIsNone(await other.get())
            self.assertEqual(len(self.live._leases["a"].streams), 1)
            self.assertEqual(len(self.live._leases["b"].streams), 1)
            with patch.object(self.live, "read", side_effect=AssertionError("订阅不能逐帧读短快照")):
                for seq in range(1, 11):
                    self.live.publish(self.sample(seq), _IMAGE, [_TRACK])
                    item = await fast.get()
                    assert item is not None
                    self.assertEqual((item.frame.seq, item.frame.pixels), (seq, b""))
                self.assertTrue(other.empty())
                self.assertEqual(slow.qsize(), 1)
                latest = await slow.get()
                assert latest is not None
                self.assertEqual(latest.frame.seq, 10)
                self.live.publish(self.sample(10, "b"), _IMAGE, [])
                empty = await other.get()
                assert empty is not None
                self.assertEqual((empty.frame.channel, empty.frame.seq, empty.boxes), ("b", 10, ()))
                self.assertTrue(fast.empty())
        self.assertFalse(bridge._groups)

    async def test_backpressure_only_releases_slow_socket(self) -> None:
        """图像连接握手后不再读。发送超时应仅断开该路，元数据连接仍收到下一次实测。"""
        self.enterContext(serve_analysis(self.root, self.live, self.allowed.is_set))
        frames = stream_analysis(self.root, self.plan, "a", "first", image=True)
        metadata = stream_analysis(self.root, self.plan, "a", "first")
        removed = Event()
        unsubscribe = self.live.unsubscribe

        def released(key: str, event: int) -> None:
            """在真实写线程释放对端后发信号。

            :param key: 订阅的机位。
            :param event: 当前连接描述符。
            """
            unsubscribe(key, event)
            removed.set()

        async with asyncio.timeout(4), aclosing(frames), aclosing(metadata):
            self.assertIsNone(await anext(frames))
            self.assertIsNone(await anext(metadata))
            with patch.object(self.live, "unsubscribe", released):
                for seq in range(1, 9):
                    self.live.publish(self.sample(seq), _IMAGE, [_TRACK])
                    frame = await anext(metadata)
                    assert frame is not None
                    self.assertEqual((frame.frame.seq, frame.frame.pixels), (seq, b""))
                self.assertTrue(await asyncio.to_thread(removed.wait, 2))
            self.assertEqual(len(self.live._leases["a"].streams), 1)
            self.live.publish(self.sample(9), _IMAGE, [])
            latest = await anext(metadata)
            assert latest is not None
            self.assertEqual((latest.frame.seq, latest.boxes), (9, ()))

    async def test_close_and_changed_scope(self) -> None:
        """拒绝错误修订，关停无需下一帧唤醒，并回收长连接租约。"""
        changed = replace(self.plan.channels["a"], revision=2)
        stale = replace(self.plan, channels={"a": changed})
        source = stream_analysis(self.root, self.plan, "a", "first")
        async with asyncio.timeout(3), aclosing(source):
            with serve_analysis(self.root, self.live, self.allowed.is_set):
                with self.assertRaises(PermissionError):
                    await anext(stream_analysis(self.root, stale, "a", "first"))
                self.assertIsNone(await anext(source))
                self.assertEqual(len(self.live._leases["a"].streams), 1)
            with self.assertRaises(ConnectionError):
                await anext(source)
            self.assertNotIn("a", self.live._leases)
