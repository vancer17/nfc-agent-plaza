"""Mac 本地视频回放。传入只读视频和私有模型目录，从 stdin 读标定，逐帧输出匿名汇总及预览。"""

import base64
import json
import os
import signal
import sys
import tempfile
from collections.abc import Iterator
from contextlib import closing
from pathlib import Path
from types import FrameType

import av
import certifi
import cv2

from scripts.monitor.vision.capture import CLOCK, Sampler
from scripts.monitor.vision.detector import Detector, ensure_model
from scripts.monitor.vision.engine import Engine


def frames(path: Path, fps: int) -> Iterator[tuple[float, av.VideoFrame]]:
    """只打开本地视频容器，不解析播放列表和远程源。按媒体时间采样，快进与解码耗时不计入客流。"""
    sampler = Sampler(fps)
    options = {"protocol_whitelist": "file,pipe", "format_whitelist": "mov,matroska,webm"}
    with av.open(str(path), options=options) as source:
        video = source.streams.video[0]
        video.codec_context.thread_count = 2
        start = None
        for frame in source.decode(video):
            if frame.pts is None or frame.is_corrupt:
                raise ValueError("视频帧或时间信息损坏")
            stamp = frame.pts * frame.time_base
            if start is None:
                start = stamp
            elapsed = float(stamp - start)
            if sampler.take(round(elapsed * CLOCK)):
                yield elapsed, frame
        if start is None:
            raise ValueError("视频没有可用画面")


def preview(frame: av.VideoFrame) -> str:
    """同一分析帧降采样成浏览器预览，避免持久化原视频、临时画面或轨迹。"""
    scale = min(1.0, 1024 / max(frame.width, frame.height))
    image = frame.reformat(
        width=max(1, round(frame.width * scale)),
        height=max(1, round(frame.height * scale)),
        format="bgr24",
    )
    ok, jpeg = cv2.imencode(".jpg", image.to_ndarray(), [cv2.IMWRITE_JPEG_QUALITY, 77])
    if not ok:
        raise ValueError("无法编码预览")
    return base64.b64encode(jpeg).decode("ascii")


def send(payload: dict) -> None:
    """逐行发送可展示数据。管道背压会限制解码速率。"""
    print(json.dumps(payload, ensure_ascii=False, separators=(",", ":")), flush=True)


def run(video: Path, models: Path, plan: dict) -> None:
    """使用现有门线、区域、停留和热力算法，每次分析创建独立的临时统计库。"""
    rule = {
        "cameraId": "clip",
        "sourceId": "offline",
        "enabled": True,
        "revision": 1,
        "quality": "main",
        "fps": 5,
        "door": plan.get("door"),
        "zones": plan.get("zones", []),
    }
    with tempfile.TemporaryDirectory() as temp:
        try:
            engine = Engine(rule, Path(temp) / "stats.sqlite", "demo", offline=True)
        except ValueError as exc:
            send({"error": str(exc)})
            return
        with closing(engine), closing(frames(video, rule["fps"])) as samples:
            send({"status": "正在校验客流模型，首次使用会自动下载…"})
            detector = Detector(ensure_model("tiny", models, True), 2)
            peak = 0
            for at, frame in samples:
                result = engine.observe(at, detector.detect(frame))
                summary = result["summary"]
                peak = max(peak, summary["current"])
                send({
                    "seconds": round(at, 2),
                    "image": preview(frame),
                    "peak": peak,
                    "boxes": [box["xyxy"] for box in result["boxes"] if box["counted"]],
                    "summary": summary,
                    "heat": result["heat"],
                })
        send({"done": True})


def stop(_signal: int, _frame: FrameType | None) -> None:
    """主动取消时也要退出分析会话并清理临时 SQLite。"""
    raise SystemExit(0)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, stop)
    os.environ.setdefault("SSL_CERT_FILE", certifi.where())
    run(Path(sys.argv[1]), Path(sys.argv[2]), json.load(sys.stdin))
