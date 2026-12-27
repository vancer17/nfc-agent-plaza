"""离线验证本机中继。使用虚构端点、合成帧与内存 MP4，不建立网络连接。"""

import io
import threading
import unittest
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, call, patch

import av

from scripts.monitor.live import encoder

_INPUT = "rtsp://127.0.0.1:28554/test_private_camera"
_OUTPUT = "rtsp://127.0.0.1:18554/test_private_publish"
_CHANNEL = encoder.Channel("door", _INPUT, _OUTPUT, 10)
_SPEC = {"input": _INPUT, "output": _OUTPUT, "fps": 10}


def configured(data):
    """只替换配置读取，保留实际解析与校验。"""
    with patch.object(encoder, "read_private", return_value=data):
        return encoder.channels(Path("test.json"))


def frame(stamp, width=64):
    """合成小画幅 YUV 帧，源时钟为毫秒，起点由用例决定。"""
    picture = av.VideoFrame(width, 48, "yuv420p")
    for plane in picture.planes:
        plane.update(bytes([16 + stamp % 200]) * plane.buffer_size)
    picture.time_base = Fraction(1, 1000)
    picture.pts = stamp
    return picture


def publish_to_memory(frames, **options):
    """隔离 RTSP 传输，经过实际发布循环、libx264 和 MP4 封装。"""
    source = MagicMock()
    source.__enter__.return_value = source
    source.streams.video = [
        SimpleNamespace(codec_context=SimpleNamespace(name="synthetic"))
    ]
    source.decode.return_value = iter(frames)
    buffer = io.BytesIO()
    output = av.open(buffer, "w", format="mp4")
    with patch.object(av, "open", side_effect=[source, output]):
        try:
            encoder.publish(_CHANNEL, threading.Event(), MagicMock(), **options)
        except EOFError:
            # 合成输入耗尽时，实时发布循环应报告断流。
            buffer.seek(0)
            return buffer
    raise AssertionError("输入结束后没有上报断流")


class EncoderTests(unittest.TestCase):
    def test_only_loopback_rtsp_endpoints(self):
        self.assertEqual(configured({"door": _SPEC}), [_CHANNEL])
        for endpoint in (
            "rtsp://192.0.2.1:18554/live",
            "rtsp://127.0.0.1@192.0.2.1:18554/live",
            "rtsp://0.0.0.0:18554/live",
            "http://127.0.0.1:18554/live",
            "rtsp://127.0.0.1:554/live",
            "rtsp://127.0.0.1/live",
            _OUTPUT + "/other",
            _OUTPUT + "?token=example",
            _OUTPUT + "#other",
        ):
            for key in ("input", "output"):
                with (
                    self.subTest(key=key, endpoint=endpoint),
                    self.assertRaises(ValueError),
                ):
                    configured({"door": {**_SPEC, key: endpoint}})

    def test_no_duplicate_routes_or_invalid_rate(self):
        for data in (
            {"door": dict(_SPEC, output=_INPUT)},
            {"door": _SPEC, "area": dict(_SPEC, output=_OUTPUT + "_area")},
            {"door": dict(_SPEC, fps=True)},
            {"door": dict(_SPEC, fps=0)},
            {"door": dict(_SPEC, fps=61)},
            {"bad/name": _SPEC},
        ):
            with self.subTest(data=data), self.assertRaises(ValueError):
                configured(data)

    def test_real_h264_without_b_frames_preserves_irregular_timestamps(self):
        # 初始 PTS 非零，刻意使用不等间隔，跨越两次 GOP 边界。
        stamps = [1250 + i * 100 + (i % 3) * 7 for i in range(23)]
        buffer = publish_to_memory(frame(stamp) for stamp in stamps)
        with av.open(buffer, "r", format="mp4") as video:
            stream = video.streams.video[0]
            decoded = list(video.decode(stream))
            self.assertEqual(stream.codec_context.name, "h264")
            self.assertFalse(stream.codec_context.has_b_frames)
            self.assertEqual(
                (stream.codec_context.width, stream.codec_context.height), (64, 48)
            )
            self.assertFalse(
                any(f.pict_type == av.video.frame.PictureType.B for f in decoded)
            )
            self.assertEqual(
                [i for i, f in enumerate(decoded) if f.key_frame], [0, 10, 20]
            )
            self.assertEqual(
                [f.pts * f.time_base for f in decoded],
                [Fraction(stamp - stamps[0], 1000) for stamp in stamps],
            )

    def test_standard_camera_waits_for_timed_keyframe(self):
        """中途接入的标准码流跳过不完整的首帧，固定机位的校验不变。"""
        missing, key = frame(0), frame(100)
        missing.pts = None
        missing.key_frame = key.key_frame = True
        buffer = publish_to_memory([missing, frame(50), key, frame(200)], expected_size=(64, 48))
        with av.open(buffer, "r", format="mp4") as video:
            self.assertEqual(len(list(video.decode(video.streams.video[0]))), 2)
        with self.assertRaises(ValueError):
            publish_to_memory([key], expected_size=(128, 48))
        with self.assertRaises(ValueError):
            publish_to_memory([missing])

    def test_stream_discontinuity_stops_current_encoder(self):
        for next_frame in (frame(100), frame(90), frame(3100), frame(200, width=80)):
            with self.subTest(next_frame=next_frame), self.assertRaises(ValueError):
                publish_to_memory([frame(100), next_frame])

    def test_only_completed_publications_extend_deadline(self):
        """编码器首个包发出后才缩短超时，第二次写入阻塞或失败不能续期。"""
        source, output = MagicMock(), MagicMock()
        source.__enter__.return_value = source
        source.streams.video = [
            SimpleNamespace(codec_context=SimpleNamespace(name="test"))
        ]
        source.decode.return_value = [frame(0), frame(100)]
        output.__enter__.return_value = output
        output.mux.side_effect = [None, OSError()]
        stream = MagicMock()
        stream.encode.return_value = [object()]
        stop = threading.Event()
        with (
            patch.object(av, "open", side_effect=[source, output]),
            patch.object(encoder, "configure", return_value=stream),
            patch.object(encoder.signal, "alarm", create=True) as alarm,
            patch.object(stop, "wait", side_effect=lambda _: stop.set()),
            self.assertLogs("monitor.encoder", "WARNING"),
        ):
            encoder.supervise(_CHANNEL, stop)
        self.assertEqual(alarm.call_args_list, [call(45), call(20), call(0)])

    def test_retry_without_exposing_rtsp_endpoints_or_failure_text(self):
        private = f"{_INPUT} -> {_OUTPUT} password=placeholder"
        failures = [
            av.error.InvalidDataError(1, private),
            OSError(private),
            EOFError(private),
        ]
        stop = threading.Event()
        with (
            patch.object(encoder, "publish", side_effect=failures),
            patch.object(encoder.signal, "alarm", create=True),
            patch.object(
                stop,
                "wait",
                side_effect=lambda delay: stop.set() if delay >= 4 else None,
            ) as wait,
            self.assertLogs("monitor.encoder", "WARNING") as messages,
        ):
            encoder.supervise(_CHANNEL, stop)
        self.assertEqual(wait.call_args_list, [call(1), call(2), call(4)])
        self.assertEqual(len(messages.output), 3)
        self.assertIn("door", messages.output[0])
        self.assertIn("InvalidDataError", messages.output[0])
        for secret in (
            "test_private_camera",
            "test_private_publish",
            "placeholder",
            "rtsp://",
        ):
            self.assertNotIn(secret, str(messages.output) + repr(_CHANNEL))
