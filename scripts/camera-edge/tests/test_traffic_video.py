"""本机监控的离线媒体验收。用合成 I420 帧验证隐私遮挡、两种传输封装和慢端恢复，不访问摄像头。"""

import asyncio
import io
import json
import time
import unittest
from contextlib import closing
from fractions import Fraction
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

if find_spec("aiortc") is None:
    raise unittest.SkipTest("完整视频验收使用独立的监控运行时")

import av
from aiortc.codecs.h264 import H264Encoder, h264_depayload

from camera_edge.client import NativeFrame
from camera_edge.native import i420
from monitor.bridge import Bridge
from monitor.video import CLOCK, Chunk, Encoder, Hub, Viewer
from tests.test_native import native_fixture
from traffic.config import parse_plan

_WIDTH, _HEIGHT = 320, 180  # 合成原画幅，色度为一半宽高。
_AREA = _WIDTH * _HEIGHT
_PIXELS = bytes([180]) * _AREA + bytes([72]) * (_AREA // 4) + bytes([174]) * (_AREA // 4)


def _rect(x: int, y: int, right: int, bottom: int) -> list[list[float]]:
    """将测试卡像素边界归一化，故意保留奇数边界以检查色度扩张。"""
    return [[a / _WIDTH, b / _HEIGHT] for a, b in ((x, y), (right, y), (right, bottom), (x, bottom))]


def _plan() -> dict[str, object]:
    """两个遮挡区分别覆盖左上、右下并在中间重叠。"""
    now = int(time.time())
    return {"shop": "sample", "gateway": "local", "start": now - 1, "end": now + 120, "channels": [{
        "id": "a", "source_id": "source-a", "size": [_WIDTH, _HEIGHT], "authorized": True, "revision": 1,
        "exclude": [_rect(51, 19, 164, 104), _rect(100, 60, 245, 140)],
    }]}


def _frame(ms: int) -> NativeFrame:
    """带任意毫秒 PTS 的恒定彩色源帧，时间原点由编码器自行选择。"""
    now = time.monotonic_ns()
    return NativeFrame("a", "source-a", "only", ms, ms, Fraction(1, 1000), now, now, _WIDTH, _HEIGHT, _PIXELS)


def _focus() -> bool:
    """模拟当前选中窗口。"""
    return True


def _rtp(chunks: list[Chunk]) -> list[av.VideoFrame]:
    """按真实 aiortc 路径分片与解包，再用独立的 H.264 解码器还原原画幅和时间戳。"""
    packer = H264Encoder()
    decoder = av.CodecContext.create("h264", "r")
    frames: list[av.VideoFrame] = []
    for chunk in chunks:
        packet = av.Packet(chunk.data)
        packet.time_base, packet.pts, packet.dts = CLOCK, chunk.pts, chunk.pts
        payloads, pts = packer.pack(packet)
        sample = av.Packet(b"".join(h264_depayload(payload) for payload in payloads))
        sample.time_base, sample.pts, sample.dts = CLOCK, pts, pts
        frames.extend(frame for frame in decoder.decode(sample) if isinstance(frame, av.VideoFrame))
    return frames


def _mp4(header: bytes, chunks: list[Chunk]) -> list[av.VideoFrame]:
    """与浏览器一样从初始化段和独立媒体片段顺序读取，允许从中途关键帧开始。"""
    with av.open(io.BytesIO(header + b"".join(chunk.data for chunk in chunks)), "r", format="mp4") as stream:
        return [frame for frame in stream.decode(video=0) if isinstance(frame, av.VideoFrame)]


class VideoTest(unittest.TestCase):
    """两种媒体承载同一份已经遮挡的画面及真实的非等距采样时间。"""

    def test_chroma_union(self) -> None:
        """遮挡前处理逐像素核查 Y 和两个色度面，覆盖交叠处、边界外扩和普通区域。"""
        source = _frame(100)
        with closing(Encoder(parse_plan(_plan()).channels["a"])) as encoder:
            data = i420(encoder.image(source))
        for x, y, blocked in ((50, 18, True), (80, 40, True), (120, 80, True), (210, 110, True),
                              (246, 120, False), (20, 70, False), (210, 40, False), (80, 110, False)):
            offset = _AREA + y // 2 * (_WIDTH // 2) + x // 2
            self.assertEqual((data[y * _WIDTH + x], data[offset], data[offset + _AREA // 4]),
                             (16, 128, 128) if blocked else (180, 72, 174))
        self.assertEqual(source.pixels, _PIXELS)

    def test_decode_and_time(self) -> None:
        """验证两端实际可解码、遮挡已生效、跨秒关键帧可独立起播且不把源时间固定为 20 fps。"""
        times = [7000, 7050, 7100, 7280, 7560, 7990, 8000, 8070, 8150]
        with closing(Encoder(parse_plan(_plan()).channels["a"])) as encoder:
            pairs = [encoder.encode(_frame(ms)) for ms in times]
            self.assertRegex(encoder.mime, r'^video/mp4; codecs="avc1\.[a-f0-9]{6}"$')
            packets = [part for part, _ in pairs]
            fragments = [piece for _, piece in pairs if piece]
            self.assertEqual(len(fragments), len(times) - 1)
            for packet, fragment in zip(packets[:-1], fragments, strict=True):
                self.assertEqual((fragment.pts, fragment.key, fragment.received),
                                 (packet.pts, packet.key, packet.received))
            self.assertTrue(packets[6].key)
            for start in (0, 6):
                for kind, frames, stamps in (
                    ("RTP", _rtp(packets[start:]), times[start:]),
                    ("fMP4", _mp4(encoder.header, fragments[start:]), times[start:-1]),
                ):
                    with self.subTest(kind=kind, start=start):
                        self.assertEqual(len(frames), len(stamps))
                        for frame, ms in zip(frames, stamps, strict=True):
                            self.assertEqual((frame.width, frame.height), (_WIDTH, _HEIGHT))
                            if frame.pts is None or frame.time_base is None:
                                self.fail("解码帧缺少源时间")
                            self.assertEqual(frame.pts * frame.time_base, Fraction(ms - times[0], 1000))
                            data = i420(frame)
                            self.assertLess(data[80 * _WIDTH + 120], 23)
                            self.assertGreater(data[70 * _WIDTH + 20], 155)
            for invalid in (8150, 8100, 10000):
                with self.assertRaises(ValueError):
                    encoder.encode(_frame(invalid))


class SubscriptionTest(unittest.IsolatedAsyncioTestCase):
    """压测单个慢读者并验证两个协议共享同一上游，正常读者独立收帧。"""

    async def test_slow_reader(self) -> None:
        """预测帧不能独立起播。积压超过五帧后清空旧组，待下一关键帧恢复，过期或断流即结束。"""
        for media in (True, False):
            viewer = Viewer(media, _focus)
            now = time.monotonic_ns()
            viewer.push(Chunk(b"late", False, 0, now))
            viewer.push(Chunk(b"first", True, 1, now))
            self.assertEqual((await viewer.next()).data, b"first")
            for index in range(7):
                viewer.push(Chunk(b"old", index == 0, index, now))
            viewer.push(Chunk(b"new", True, 8, now))
            viewer.push(Chunk(b"next", False, 9, now))
            self.assertEqual((await viewer.next()).data, b"new")
            self.assertEqual((await viewer.next()).data, b"next")
            viewer.push(Chunk(b"expired", True, 10, now - 2_000_000_000))
            with self.assertRaises(OSError):
                await viewer.next()
            viewer.push(Chunk(b"pending", True, 11, now))
            viewer.push(None)
            with self.assertRaises(OSError):
                await viewer.next()

    async def test_shared_subscription_and_revocation(self) -> None:
        """P0 每路只接受一个连接，同时订阅两个出口必须共享同一帧，计划撤销会清空两端队列。"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            config = root / "plan.json"
            config.write_text(json.dumps(_plan()))
            config.chmod(0o600)
            bridge = Bridge(config, root, root / "traffic.sqlite", ["a"])
            channel = bridge.plan.channels["a"]
            hub = Hub(bridge)
            async with (native_fixture(root, channels=("a",), size=channel.size),
                        hub.watch(channel, False, _focus) as rtc, hub.watch(channel, True, _focus) as media):
                packet, fragment = await asyncio.gather(rtc.next(), media.next())
                self.assertEqual((packet.key, packet.pts, packet.received), (True, 0, fragment.received))
                self.assertEqual((fragment.key, fragment.pts), (True, 0))
                if media.init is None:
                    self.fail("缺少 fMP4 初始化段")
                self.assertEqual(len(_mp4(media.init[1], [fragment])), 1)
                self.assertEqual(len(_rtp([packet])), 1)
                config.unlink()
                await asyncio.wait_for(asyncio.gather(*hub.workers), 2)
                for viewer in (rtc, media):
                    with self.assertRaises(OSError):
                        await viewer.next()
