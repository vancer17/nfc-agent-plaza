"""摄像头边缘服务的单通道软件解码。只消费网关视频，由监督进程负责重连和代次。"""

from collections.abc import Callable
from dataclasses import dataclass, field
from fractions import Fraction
from time import monotonic_ns

import av
from av.container import InputContainer
from av.video.reformatter import VideoReformatter

WIDTH, HEIGHT = 544, 320  # 订阅端接收的紧凑 BGR24 尺寸。
DETAIL_SIZE = (864, 480)  # 细节订阅从同一次源帧直接缩放，常规订阅保持原尺寸。
DETAIL_FLAG = 0x80  # 订阅固定细节尺寸。
SOURCE_FLAG = 0x40  # 订阅与输入同尺寸的 BGR 抽样，低六位为帧率。
MAX_AGE_NS = 1_000_000_000  # 解复用后已超过一秒的帧不再交付。
MAX_GAP_SECONDS = 3  # 呈现时间异常跨越三秒时重建会话。
type NativeOutput = Callable[[av.VideoFrame, int, Fraction], None]  # 已校验时钟的源帧，独立于分析抽样。


@dataclass(frozen=True, slots=True)
class Frame:
    """单路抽帧结果。解码前后的单调时钟只衡量本地耗时，pts 采用展开后的源时间基。"""

    pts: int
    time_base: Fraction
    recv_mono_ns: int
    ready_mono_ns: int
    width: int
    height: int
    pixels: bytes = field(repr=False)
    source_width: int
    source_height: int
    codec: str
    input_fps: float | None
    video_bps: int | None
    gop_seconds: float | None
    detail: bytes = field(default=b"", repr=False)  # 仅本机有细节订阅时生成。
    source_pixels: bytes = field(default=b"", repr=False)


@dataclass(slots=True)
class _Media:
    """以源 PTS 计量解码帧率和已读取的视频包负载，不含传输开销，窗口未满时保持未知。"""

    start: Fraction = Fraction(0)
    key_at: Fraction = Fraction(0)
    frames: int = 0
    payload: int = 0
    fps: float | None = None
    bps: int | None = None
    gop: float | None = None

    def record(self, current: Fraction, key: bool) -> None:
        """抽帧前记录所有有效帧，每满两秒结算一次，关键帧间隔独立更新。"""
        self.frames += 1
        if key:
            self.gop = round(float(current - self.key_at), 3)
            self.key_at = current
        elapsed = current - self.start
        if elapsed >= 2:
            self.fps = round(float(self.frames / elapsed), 3)
            self.bps = round(self.payload * 8 / elapsed) if self.payload else None
            self.start = current
            self.frames = self.payload = 0


class _Timeline:
    """每次连接单独维护呈现时间轴，先确认关键帧和时钟，再按到期时刻选样。"""

    def __init__(self) -> None:
        """清空源格式、回绕计数和采样相位，禁止跨会话复用。"""
        self.shape: tuple[int, int, Fraction] | None = None
        self.previous = 0
        self.offset = 0
        self.last: Fraction | None = None
        self.due = Fraction(0)
        self.rate = 0
        self.media = _Media()

    def reject(self) -> None:
        """预热错误回到等待关键帧阶段，运行中遇到坏帧则要求监督进程切代。"""
        if self.last is not None:
            raise OSError("视频帧损坏或缺少时间戳")
        self.shape = None
        self.offset = 0

    def select(self, frame: av.VideoFrame, rate: int,
               native: NativeOutput | None = None) -> tuple[int, Fraction] | None:
        """按解码后的呈现顺序展开时间戳，输出到期帧的时钟信息，低帧率时不补帧。"""
        raw = frame.pts
        base = Fraction(frame.time_base.numerator, frame.time_base.denominator)
        if raw is None or base <= 0 or frame.is_corrupt or frame.decode_error_flags:
            self.reject()
            return None
        shape = frame.width, frame.height, base
        if self.shape is None:
            if frame.key_frame:
                self.shape = shape
                self.previous = raw
                self.media = _Media(start=raw * base, key_at=raw * base)
            return None
        if self.shape != shape:
            raise OSError("视频分辨率或时间基变化")
        delta = raw - self.previous
        # libav 通常已经展开时间戳。仅在 90 kHz 时基的 RTP / MPEG 边界接受自然回绕。
        if delta < 0 and base == Fraction(1, 90_000):
            for modulus in (1 << 32, 1 << 33):
                if 0 < (delta + modulus) * base <= MAX_GAP_SECONDS:
                    self.offset += modulus
                    delta += modulus
                    break
        if delta <= 0 or delta * base > MAX_GAP_SECONDS:
            if self.last is not None:
                raise OSError("视频呈现时间停滞或跳变")
            self.reject()
            return None
        self.previous = raw
        pts = raw + self.offset
        current = pts * base
        self.media.record(current, frame.key_frame)
        if native is not None:
            native(frame, pts, base)
        step = Fraction(1, rate)
        if self.last is None or self.rate != rate:
            self.rate = rate
            self.due = current if self.last is None else self.last + step
        if current < self.due:
            return None
        self.due += (1 + (current - self.due) // step) * step
        self.last = current
        return pts, base


def _pixels(scaler: VideoReformatter, frame: av.VideoFrame, size: tuple[int, int]) -> bytes:
    """对入选的解码帧直接缩放并移除 libav 行填充。

    :param scaler: 当前分辨率独占的变换缓存。
    :param frame: 尚未缩小的源帧。
    :param size: 预定义的订阅宽高。
    :returns: 紧凑的 BGR24 副本。
    """
    width, height = size
    image = scaler.reformat(frame, width=width, height=height, format="bgr24",
                            interpolation="BILINEAR", threads=1)
    plane = image.planes[0]
    stride = plane.line_size
    row = width * 3
    data = memoryview(plane)
    if stride == row:
        return bytes(data[:row * height])
    return b"".join(data[i * stride:i * stride + row] for i in range(height))


def _read(source: InputContainer, fps: Callable[[], int], emit: Callable[[Frame], None],
          heartbeat: Callable[[str], None], native: NativeOutput | None = None,
          detail: Callable[[], bool] | None = None, source_pixels: Callable[[], bool] | None = None) -> None:
    """解码唯一的视频通道，用源包附带的接收时间追踪 B 帧重排，分别报告预热和主动抽帧。"""
    streams = source.streams.video
    if len(streams) != 1:
        raise OSError("需要且只允许一条视频轨")
    video = streams[0]
    codec = video.codec_context
    if codec.name not in ("h264", "hevc"):
        raise OSError("仅支持 H.264 和 H.265")
    codec.thread_count = 2
    codec.thread_type = "SLICE"
    codec.copy_opaque = True
    clock = _Timeline()
    scaler = VideoReformatter()
    detail_scaler = VideoReformatter()
    original = VideoReformatter()
    heartbeat("warmup")
    for packet in source.demux(video):
        if packet.is_corrupt:
            heartbeat("rejected")
            clock.reject()
            continue
        if packet.size:
            packet.opaque = monotonic_ns()
            clock.media.payload += packet.size
        try:
            frames = packet.decode()
        except av.error.InvalidDataError:
            heartbeat("rejected")
            clock.reject()
            continue
        for frame in frames:
            if not isinstance(frame, av.VideoFrame):
                raise OSError("视频轨类型变化")
            selected = clock.select(frame, fps(), native)
            if selected is None:
                heartbeat("rejected" if clock.last is None else "sampled_out")
                continue
            recv = frame.opaque
            if not isinstance(recv, int):
                raise OSError("缺少源包接收时间")
            if monotonic_ns() - recv > MAX_AGE_NS:
                heartbeat("stale")
                continue
            pixels = _pixels(scaler, frame, (WIDTH, HEIGHT))
            extra = _pixels(detail_scaler, frame, DETAIL_SIZE) if detail and detail() else b""
            raw = b""
            if source_pixels and source_pixels() and frame.width * frame.height <= 4096 * 2160:
                raw = _pixels(original, frame, (frame.width, frame.height))
            ready = monotonic_ns()
            if ready - recv > MAX_AGE_NS:
                heartbeat("stale")
                continue
            pts, base = selected
            emit(Frame(pts, base, recv, ready, WIDTH, HEIGHT, pixels,
                       frame.width, frame.height, codec.name,
                       clock.media.fps, clock.media.bps, clock.media.gop, extra, raw))


def decode(url: str, fps: Callable[[], int], emit: Callable[[Frame], None],
           heartbeat: Callable[[str], None], native: NativeOutput | None = None,
           detail: Callable[[], bool] | None = None, source_pixels: Callable[[], bool] | None = None) -> None:
    """在独立解码进程打开网关 RTSP 流，按当前档位送帧，错误对外仅返回安全原因。"""
    # FFmpeg 错误可能包含授权链接。只在专属工作进程内关闭其原生日志。
    av.logging.set_level(None)
    av.logging.set_libav_level(-8)
    try:
        with av.open(url, format="rtsp", timeout=(16, 10), options={
            "rtsp_transport": "tcp", "allowed_media_types": "video",
            "analyzeduration": "500000", "probesize": "262144",
        }) as source:
            _read(source, fps, emit, heartbeat, native, detail, source_pixels)
    except (av.error.HTTPUnauthorizedError, av.error.HTTPForbiddenError, av.error.PermissionError):
        raise PermissionError("视频源拒绝授权") from None
    except av.error.FFmpegError:
        raise OSError("视频流连接或解码失败") from None
    raise OSError("视频流结束")
