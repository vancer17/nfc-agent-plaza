"""回环 RTSP 媒体回归。使用合成视频验证带 B 帧的主码流重封装后仍可正常解码。"""

import shutil
import subprocess
import tempfile
import threading
import time
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from av.video.frame import PictureType

from scripts.monitor.devices import media
from scripts.monitor.devices.sharing import Relay
from scripts.monitor.devices.tests.test_sharing import local_port


def _publish(url: str, codec: str) -> subprocess.Popen:
    """生成低分辨率测试图，每秒一个关键帧，强制使用双向预测，限制编码线程。"""
    encoder = "x265" if codec == "h265" else "x264"
    params = "bframes=2:b-adapt=0:scenecut=0"
    if encoder == "x265":
        params += ":pools=none:frame-threads=1:log-level=error"
    return subprocess.Popen(
        [
            "ffmpeg", "-nostdin", "-loglevel", "error", "-re", "-f", "lavfi",
            "-i", "testsrc2=size=160x120:rate=12", "-an", "-c:v", "lib" + encoder,
            "-preset", "veryfast", "-threads", "1", "-g", "12", "-bf", "2",
            "-" + encoder + "-params", params, "-f", "rtsp", "-rtsp_transport", "tcp", url,
        ],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
    )


@unittest.skipUnless(shutil.which("mediamtx") and shutil.which("ffmpeg"), "需要 MediaMTX 与 ffmpeg")
class RemuxTests(unittest.TestCase):
    """所有发布者与读者均绑定回环，监听与进程在单项测试结束时销毁。"""

    def setUp(self) -> None:
        """只开放两条路径，分别作为模拟录像机和管理器的私有输出。"""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        relay = Relay(Path(folder.name))
        self.addCleanup(relay.close)
        address = f"127.0.0.1:{local_port()}"
        relay.apply({
            "rtspAddress": address,
            "rtspTransports": ["tcp"],
            "rtmp": False, "hls": False, "webrtc": False, "srt": False, "moq": False,
            "paths": {"camera": {"source": "publisher"}, "copy": {"source": "publisher"}},
        })
        self.source = f"rtsp://{address}/camera"
        self.destination = f"rtsp://{address}/copy"

    def _check(self, codec: str) -> None:
        """等到第一个转发包抵达再订阅读回，获取跨越两组关键帧的连续图像。"""
        publisher = _publish(self.source, codec)
        self.addCleanup(publisher.wait, timeout=3)
        self.addCleanup(publisher.terminate)
        time.sleep(0.6)
        self.assertIsNone(publisher.poll(), "模拟编码器未启动")
        job = {
            "source": self.source, "destination": self.destination,
            "codec": codec, "width": 160, "height": 120, "fps": 12,
        }
        ready = threading.Event()
        stop = threading.Event()

        def progress() -> None:
            """正常结束时走与生产相同的中断分支。"""
            ready.set()
            if stop.is_set():
                raise InterruptedError

        def forward() -> None:
            """将启动失败直接传回用例，避免等待不存在的输出。"""
            try:
                media._forward(job, progress)
            except InterruptedError:
                if not stop.is_set():
                    raise
            finally:
                ready.set()

        with ThreadPoolExecutor(max_workers=1) as pool:
            worker = pool.submit(forward)
            try:
                self.assertTrue(ready.wait(10), "转发未就绪")
                if worker.done():
                    worker.result()
                    self.fail("转发过早退出")
                with media._open(self.destination) as output:
                    self.assertEqual(len(output.streams), 1)
                    video = output.streams.video[0]
                    self.assertEqual(video.codec_context.name, "hevc" if codec == "h265" else "h264")
                    video.codec_context.thread_count = 1
                    frames = []
                    for frame in output.decode(video):
                        self.assertFalse(frame.is_corrupt)
                        frames.append((frame.pts, frame.pict_type))
                        if len(frames) >= 24:
                            break
                    self.assertEqual(len(frames), 24)
                    self.assertIn(PictureType.B, [picture for _, picture in frames])
                    pts = [stamp for stamp, _ in frames if stamp is not None]
                    self.assertGreaterEqual(len(pts), 23)
                    self.assertTrue(all(a < b for a, b in zip(pts, pts[1:])))
            finally:
                stop.set()
                worker.result(timeout=7)

    def test_h264_with_b_frames(self) -> None:
        """含双向预测的 H.264 仍按原编解码格式提供。"""
        self._check("h264")

    def test_h265_with_b_frames(self) -> None:
        """HEVC 原流提供给本机转码与支持该编码的读者。"""
        self._check("h265")
