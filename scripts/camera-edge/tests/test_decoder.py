"""边缘摄像头解码契约，使用离线 FFmpeg 色卡及明确的呈现时间序列。"""

import io
import socket
import subprocess
import unittest
from fractions import Fraction
from unittest.mock import patch

import av

from camera_edge.decoder import Frame, _read, _Timeline, decode


def _frame(pts: int | None, key: bool = False, width: int = 16) -> av.VideoFrame:
    """构造携带 90 kHz 时钟的解码帧，单独验证预热与跳时处理。"""
    frame = av.VideoFrame(width, 16)
    frame.key_frame = key
    frame.time_base = Fraction(1, 90_000)
    frame.pts = pts
    return frame


def _five() -> int:
    """测试通道的实时目标档位。"""
    return 5


def _fixture(encoder: str, color: str, count: int = 10) -> io.BytesIO:
    """通过独立的软件编码器生成包含 B 帧的静止色卡视频，不落盘。"""
    process = subprocess.run([
        "ffmpeg", "-v", "error", "-nostdin", "-f", "lavfi",
        "-i", f"color={color}:size=384x256:rate=10", "-frames:v", str(count), "-g", "10",
        "-c:v", encoder, "-threads:v", "1", "-bf", "2",
        "-x265-params", "pools=1:log-level=error", "-f", "matroska", "pipe:1",
    ], check=True, stdout=subprocess.PIPE, timeout=20)
    return io.BytesIO(process.stdout)


class DecoderTest(unittest.TestCase):
    """软件解码只交付新鲜的顺序帧，静止画面和编码重排均属于有效输入。"""

    def test_static_b_frames(self) -> None:
        """通过两种实际编码核对抽帧时间轴、颜色、紧凑行宽与视频源尺寸。"""
        for encoder, color, channel in (("libx264", "red", 2), ("libx265", "blue", 0)):
            with self.subTest(encoder=encoder), av.open(_fixture(encoder, color), mode="r") as video:
                frames: list[Frame] = []
                events: list[str] = []
                _read(video, _five, frames.append, events.append)
                self.assertEqual(events[:2], ["warmup", "rejected"])
                self.assertEqual(events.count("sampled_out"), 4)
                self.assertEqual([f.pts * f.time_base for f in frames],
                                 [Fraction(t, 10) for t in range(1, 10, 2)])
                for frame in frames:
                    self.assertLessEqual(frame.recv_mono_ns, frame.ready_mono_ns)
                    self.assertEqual((frame.source_width, frame.source_height), (384, 256))
                    self.assertEqual((frame.width, frame.height), (544, 320))
                    self.assertEqual(len(frame.pixels), 544 * 320 * 3)
                    for i in (0, 544 * 3, -3):
                        self.assertGreater(frame.pixels[i + channel], 230)
                        self.assertLess(frame.pixels[i + 2 - channel], 20)

    def test_measured_source_is_independent_of_sampling(self) -> None:
        """源帧率和压缩负载按 PTS 窗口计量，关键帧间隔不受五帧采样影响。"""
        with av.open(_fixture("libx264", "blue", 30), mode="r") as video:
            frames: list[Frame] = []
            events: list[str] = []
            _read(video, _five, frames.append, events.append)
        self.assertIsNone(frames[0].input_fps)
        self.assertIsNone(frames[0].gop_seconds)
        self.assertIsNone(frames[0].video_bps)
        self.assertEqual(frames[-1].input_fps, 10)
        self.assertEqual(frames[-1].gop_seconds, 1)
        self.assertGreater(frames[-1].video_bps or 0, 0)
        self.assertEqual(len(frames), 15)

    def test_stale_frames(self) -> None:
        """真实解码期间模拟本地停顿，过期帧要单列拒收且不能交付。"""
        with av.open(_fixture("libx264", "red"), mode="r") as video:
            frames: list[Frame] = []
            events: list[str] = []
            with patch("camera_edge.decoder.monotonic_ns", side_effect=range(0, 10**12, 10**9 + 1)):
                _read(video, _five, frames.append, events.append)
            self.assertEqual(events.count("rejected"), 1)
            self.assertEqual(events.count("stale"), 5)
            self.assertFalse(frames)

    def test_no_endpoint_in_error(self) -> None:
        """连接仅绑定未监听的本地端口，公开错误不包含凭据或地址。"""
        with socket.socket() as port:
            port.bind(("127.0.0.1", 0))
            endpoint = f"rtsp://user:fixture@127.0.0.1:{port.getsockname()[1]}/test"
            with self.assertRaises(OSError) as error:
                decode(endpoint, _five, self.fail, self.fail)
        self.assertNotIn("fixture", str(error.exception))
        self.assertNotIn("127.0.0.1", str(error.exception))

    def test_warmup_discontinuity(self) -> None:
        """启动时无法确认时间轴就等待下一关键帧，绝不按固定帧数放行。"""
        clock = _Timeline()
        for pts, key in [(0, False), (500, True), (500, False), (9000, False), (18000, True)]:
            self.assertIsNone(clock.select(_frame(pts, key), 5))
        self.assertEqual(clock.select(_frame(27000), 5), (27000, Fraction(1, 90000)))

    def test_dynamic_sampling_and_sparse_source(self) -> None:
        """动态降档和恢复仍按 PTS 选帧，源帧不足时不制造重复观测。"""
        clock = _Timeline()
        observed = []
        for i, fps in enumerate([5, 5, 5, 5, 2, 2, 2, 2, 2, 10]):
            if clock.select(_frame(9000 * i, key=i == 0), fps):
                observed.append(i)
        self.assertEqual(observed, [1, 3, 8, 9])
        self.assertIsNotNone(clock.select(_frame(180000), 10))
        self.assertIsNone(clock.select(_frame(180001), 10))

    def test_clock_reset(self) -> None:
        """倒退、冻结、缺失、前跳 600 秒和分辨率改变都要求新会话。"""
        for invalid in (_frame(0), _frame(9000), _frame(None), _frame(54_009_000),
                        _frame(18000, width=32)):
            clock = _Timeline()
            clock.select(_frame(0, True), 5)
            clock.select(_frame(9000), 5)
            with self.assertRaises(OSError):
                clock.select(invalid, 5)

    def test_rtp_wrap(self) -> None:
        """正常的无符号 RTP 回绕不应切分轨迹，交付时间仍递增。"""
        clock = _Timeline()
        end = 1 << 32
        clock.select(_frame(end - 27000, True), 5)
        clock.select(_frame(end - 18000), 5)
        self.assertEqual(clock.select(_frame(0), 5), (end, Fraction(1, 90000)))
        self.assertEqual(clock.select(_frame(18000), 5), (end + 18000, Fraction(1, 90000)))
