"""原帧率预览。每个获准通道共用一份遮挡和 H.264 编码，分发时不再访问配对库。"""

import asyncio
import logging
import time
from collections.abc import AsyncIterator, Callable
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass
from fractions import Fraction

import av
import cv2
import numpy as np

from camera_edge.client import NativeFrame, native_frames
from camera_edge.decoder import MAX_AGE_NS
from traffic.config import Channel

from .bridge import Bridge
from .timing import Playback

_LOG = logging.getLogger(__name__)
CLOCK = Fraction(1, 90000)  # RTP 与 fMP4 共同使用的时间基。


class _Sink:
    """只向内存写入初始化片段和一个视频样本，绝不生成媒体文件。"""

    def __init__(self) -> None:
        """初始化不可寻址的顺序输出。"""
        self.data = bytearray()

    def write(self, part: bytes) -> int:
        """接收复用器的分段输出。"""
        self.data.extend(part)
        return len(part)

    def take(self) -> bytes:
        """取走刚完成的片段并复用容器。"""
        data = bytes(self.data)
        self.data.clear()
        return data


@dataclass(frozen=True, slots=True, repr=False)
class Chunk:
    """一路压缩样本。媒体交付前再次核验源帧龄。"""

    data: bytes
    key: bool
    pts: int
    received: int
    source: Fraction | None = None

    def fresh(self) -> bool:
        """即使客户端背压也不能交付陈旧预览。"""
        return 0 <= time.monotonic_ns() - self.received <= MAX_AGE_NS


class Encoder:
    """每个采集代次独占时间原点、遮挡掩码和编码器，禁止跨代次续接。"""

    def __init__(self, channel: Channel) -> None:
        """按原画幅预制隐私遮挡，色度面按 2×2 区块取并集。

        :param channel: 已授权视频源及正式遮挡范围。
        """
        width, height = channel.size
        self.mask = None
        if channel.exclude:
            plane = np.zeros((height, width), np.uint8)
            for polygon in channel.exclude:
                points = np.rint(np.array(polygon) * (width, height)).astype(np.int32)
                cv2.fillPoly(plane, [points], 1)
            chroma = plane.reshape(height // 2, 2, width // 2, 2).max(axis=(1, 3)).astype(bool)
            self.mask = chroma.repeat(2, 0).repeat(2, 1), chroma.ravel()
        self.sink = _Sink()
        self.container = av.open(self.sink, "w", format="mp4", options={
            "movflags": "empty_moov+frag_every_frame+default_base_moof+skip_trailer", "flush_packets": "1",
        })
        self.stream = self.container.add_stream("libx264", rate=20)
        context = self.stream.codec_context
        context.width, context.height = width, height
        context.pix_fmt, context.thread_count = "yuv420p", 1
        self.stream.time_base = context.time_base = CLOCK
        context.options = {
            "preset": "veryfast", "profile": "baseline", "tune": "zerolatency", "crf": "23",
            "x264-params": "keyint=20:scenecut=0:bframes=0:repeat-headers=1:annexb=1",
        }
        self.container.start_encoding()
        self.header = self.sink.take()
        offset = self.header.index(b"avcC") + 5
        self.mime = f'video/mp4; codecs="avc1.{self.header[offset:offset + 3].hex()}"'
        self.start: Fraction | None = None
        self.previous: Chunk | None = None
        self.last_key = -90000

    def image(self, source: NativeFrame) -> av.VideoFrame:
        """仅在送入编码器前遮挡原画幅，丢弃的帧不再转换。

        :param source: 当前采集端交付的原始 I420 帧。
        :returns: 遮挡后的 I420 媒体帧。
        """
        width, height = source.width, source.height
        data = np.frombuffer(source.pixels, np.uint8).reshape(height * 3 // 2, width)
        if self.mask is not None:
            data = data.copy()
            y, uv = self.mask
            data[:height][y] = 16
            data[height:].reshape(2, -1)[:, uv] = 128
        return av.VideoFrame.from_ndarray(data, format="yuv420p")

    def encode(self, source: NativeFrame) -> tuple[Chunk, Chunk | None]:
        """一次编码同时供 RTP 和 fMP4 使用。复用器等下一帧确定上一帧的真实时长。"""
        stamp = source.pts * source.time_base
        if self.start is None:
            self.start = stamp
        image = self.image(source)
        image.pts, image.time_base = round((stamp - self.start) / CLOCK), CLOCK
        if self.previous and not 0 < image.pts - self.previous.pts <= 135000:
            raise ValueError("源时钟不连续")
        if image.pts - self.last_key >= 90000:
            image.pict_type = av.video.frame.PictureType.I
        packet, = self.stream.encode(image)
        current = Chunk(bytes(packet), packet.is_keyframe, image.pts, source.received_ns, stamp)
        if current.key:
            self.last_key = current.pts
        self.container.mux(packet)
        segment = self.sink.take()
        prior, self.previous = self.previous, current
        if prior:
            if not segment or b"moof" not in segment[:16]:
                raise ValueError("视频片段不完整")
            return current, Chunk(segment, prior.key, prior.pts, prior.received, prior.source)
        return current, None

    def close(self) -> None:
        """最后一个订阅退出后释放编码器，尾帧不再对外交付。"""
        self.container.close()


class Viewer:
    """单个窗口最多缓存五帧，跟不上时跳至下个关键帧恢复，禁止错用参考帧。"""

    def __init__(self, media: bool, focused: Callable[[], bool]) -> None:
        """根据订阅选择 fMP4 或 Annex B，首帧必须可独立解码。"""
        self.media = media
        self.clock = Playback(media)
        self.focused = focused
        self.wait_key = True
        self.queue: asyncio.Queue[Chunk | None] = asyncio.Queue(5)
        self.init: tuple[str, bytes] | None = None

    def push(self, part: Chunk | None) -> None:
        """丢弃完整的剩余预测帧组，断流时立即清空待发队列。"""
        if self.queue.full() or part is None:
            while not self.queue.empty():
                self.queue.get_nowait()
            self.wait_key = True
        if part is None or part.key or not self.wait_key:
            self.queue.put_nowait(part)
            self.wait_key = False

    async def next(self) -> Chunk:
        """消费方停滞或上游断流时主动结束本次预览。"""
        part = await asyncio.wait_for(self.queue.get(), 2)
        if part is None or not part.fresh():
            raise OSError("画面已过期")
        return part


class Hub:
    """同一计划中通道唯一绑定来源和修订，按需创建一路共享生产者。"""

    def __init__(self, bridge: Bridge) -> None:
        """生产者和所有待交付队列都由网关事件循环持有。"""
        self.bridge = bridge
        self.groups: dict[str, set[Viewer]] = {}
        self.epochs: dict[str, str] = {}
        self.workers: set[asyncio.Task[None]] = set()

    @asynccontextmanager
    async def watch(self, channel: Channel, media: bool, focused: Callable[[], bool]) -> AsyncIterator[Viewer]:
        """按实际观看人数复用编码器。最后一人离开后在下次读帧时释放。"""
        if channel.key not in self.groups:
            if len(self.groups) >= 4:
                raise BlockingIOError("同时编码上限")
            group: set[Viewer] = set()
            self.groups[channel.key] = group
            task = asyncio.create_task(self._produce(channel, group))
            self.workers.add(task)
            task.add_done_callback(self.workers.discard)
        group = self.groups[channel.key]
        viewer = Viewer(media, focused)
        group.add(viewer)
        protocol = "mse" if media else "rtc"
        _LOG.info("预览订阅 channel=%s protocol=%s viewers=%d", channel.key, protocol, len(group))
        try:
            yield viewer
        finally:
            group.discard(viewer)
            _LOG.info("预览释放 channel=%s protocol=%s viewers=%d", channel.key, protocol, len(group))

    async def _produce(self, channel: Channel, group: set[Viewer]) -> None:
        """编码工作离开事件循环，四宫格后台窗口限制到约 10 fps，优先保留有人选中的通道。"""
        encoder = None
        last: Fraction | None = None
        try:
            source = native_frames(self.bridge.runtime, channel.key, channel.source, channel.size)
            async with aclosing(source):
                async for frame in source:
                    if not group or not self.bridge.authorized():
                        break
                    stamp = frame.pts * frame.time_base
                    if (len(self.groups) > 2 and last is not None and 0 < stamp - last < Fraction(9, 100)
                            and not any(v.focused() for v in group)):
                        continue
                    last = stamp
                    if encoder is None:
                        self.epochs[channel.key] = frame.epoch
                        encoder = await asyncio.to_thread(Encoder, channel)
                        _LOG.info("预览编码启动 channel=%s active=%d", channel.key, len(self.epochs))
                    packet, fragment = await asyncio.to_thread(encoder.encode, frame)
                    if not packet.fresh() or not self.bridge.authorized():
                        break
                    for viewer in group:
                        viewer.clock.epoch = frame.epoch
                        part = fragment if viewer.media else packet
                        if part is not None:
                            if viewer.media:
                                viewer.init = (encoder.mime, encoder.header)
                            viewer.push(part)
        except (OSError, ValueError, RuntimeError, cv2.error, av.error.FFmpegError):
            pass
        finally:
            self.groups.pop(channel.key, None)
            self.epochs.pop(channel.key, None)
            for viewer in group:
                viewer.push(None)
            if encoder:
                encoder.close()
                _LOG.info("预览编码停止 channel=%s active=%d", channel.key, len(self.epochs))
