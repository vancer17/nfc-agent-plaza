"""本机 H.265 等视频转为单路低延迟 H.264。在预览与分析分流前转换，不读取检测状态。"""

from __future__ import annotations

import argparse
import logging
import os
import re
import signal
import threading
import time
from collections.abc import Callable
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

if TYPE_CHECKING:
    import av

from ..capture.service import read_private

_LOG = logging.getLogger("monitor.encoder")
_TIME_BASE = Fraction(1, 90000)  # RTP 视频时钟，保留输入的可变帧间隔。


@dataclass(frozen=True)
class Channel:
    """每路只保留两个本机端点和编码器的标称帧率，不含摄像头厂商授权。"""

    name: str
    source: str = field(repr=False)
    destination: str = field(repr=False)
    fps: int


def channels(path: Path) -> list[Channel]:
    """本机私有配置。禁止远端发布、非 RTSP 输入、重复路径与非标准机位名。"""
    data = read_private(path)
    if len(data) > 9:
        raise ValueError("通道数错误")
    result = []
    seen = set()
    for name, spec in data.items():
        rate = spec["fps"]
        if (
            not re.fullmatch(r"[A-Za-z0-9_-]{1,64}", name)
            or type(rate) is not int
            or not 1 <= rate <= 60
        ):
            raise ValueError("机位或帧率错误")
        for url in (spec["input"], spec["output"]):
            parts = urlsplit(url)
            identity = parts.port, parts.path
            if (
                parts.scheme != "rtsp"
                or parts.hostname != "127.0.0.1"
                or not parts.port
                or parts.port < 1024
                or not re.fullmatch(r"/[a-zA-Z0-9_-]{1,128}", parts.path)
                or parts.query
                or parts.fragment
                or identity in seen
            ):
                raise ValueError("本机端点无效")
            seen.add(identity)
        result.append(Channel(name, spec["input"], spec["output"], rate))
    return result


def configure(
    output: av.container.OutputContainer, fps: int, width: int, height: int
) -> av.video.stream.VideoStream:
    """保留源分辨率。GOP 约一秒，不使用 B 帧和前瞻缓存，限制并发线程。"""
    if (
        min(width, height) <= 0
        or width % 2
        or height % 2
        or width * height > 4096 * 2160
    ):
        raise ValueError("画幅无效")
    stream = output.add_stream(
        "libx264",
        rate=fps,
        options={
            "profile": "baseline",
            "preset": "ultrafast",
            "tune": "zerolatency",
            "bf": "0",
            "crf": "21",
            "g": str(fps),
            "sc_threshold": "0",
            "threads": "2",
        },
    )
    codec = stream.codec_context
    codec.width, codec.height = width, height
    codec.time_base = _TIME_BASE
    codec.pix_fmt = "yuv420p"
    return stream


def ticks(frame: av.VideoFrame) -> int:
    """把解码帧映射到编码时间基，禁止基于处理速度推算帧率。"""
    if frame.pts is None or frame.time_base is None or frame.is_corrupt:
        raise ValueError("异常源帧")
    return round(frame.pts * frame.time_base / _TIME_BASE)


def publish(
    channel: Channel, stop: threading.Event, progress: Callable[[], None],
    *, expected_size: tuple[int, int] | None = None,
) -> None:
    """每个输入帧只编码一次，独立推给本机中继。断流或画幅改变时重建该路会话。"""
    import av

    with av.open(
        channel.source,
        format="rtsp",
        timeout=(20, 8),
        options={
            "rtsp_transport": "tcp",
            "allowed_media_types": "video",
            "analyzeduration": "500000",
            "probesize": "262144",
        },
    ) as source:
        video = source.streams.video[0]
        video.codec_context.thread_count = 2
        video.codec_context.thread_type = "SLICE"
        with av.open(
            channel.destination,
            "w",
            format="rtsp",
            options={"rtsp_transport": "tcp"},
            timeout=(8, 8),
        ) as output:
            encoder = None
            previous = None
            report = time.monotonic()
            count = 0
            for frame in source.decode(video):
                if stop.is_set():
                    return
                if expected_size is not None:
                    # 标准设备可能从 GOP 中途接入，只在首个完整且时间有效的关键帧开始转码。
                    # 已标定的画幅不能静默改变。固定采流沿用原有时钟校验和恢复策略。
                    if (frame.width, frame.height) != expected_size:
                        raise ValueError("设备画幅变更")
                    if encoder is None and (not frame.key_frame or frame.is_corrupt or frame.pts is None or not frame.time_base):
                        if time.monotonic() - report > 8:
                            raise ValueError("等待有效关键帧超时")
                        continue
                at = ticks(frame)
                if encoder is None:
                    size = frame.width, frame.height
                    encoder = configure(output, channel.fps, *size)
                    first = at
                    _LOG.info(
                        "%s 输入 %s 输出 H.264 %dx%d",
                        channel.name,
                        video.codec_context.name,
                        *size,
                    )
                if (
                    size != (frame.width, frame.height)
                    or previous is not None
                    and not 0 < at - previous < 270000
                ):
                    raise ValueError("画幅或时基变化")
                previous = at
                picture = frame.reformat(format="yuv420p")
                picture.time_base = _TIME_BASE
                picture.pts = at - first
                picture.pict_type = 0
                for packet in encoder.encode(picture):
                    output.mux(packet)
                    progress()
                    count += 1
                now = time.monotonic()
                if now - report >= 60:
                    _LOG.info("%s 发布 %.2f FPS", channel.name, count / (now - report))
                    count, report = 0, now
    raise EOFError("输入中断")


def published() -> None:
    """仅成功送出媒体包后续期。系统信号即使在库调用阻塞时也能终止本机位进程。"""
    signal.alarm(20)


def supervise(channel: Channel, stop: threading.Event) -> None:
    """每路独立退避，不在日志中输出源、密码和第三方库异常详情。"""
    import av

    delay = 1
    while not stop.is_set():
        began = time.monotonic()
        try:
            # 给建立连接、等待首个关键帧和打开发布端留出窗口。
            signal.alarm(45)
            try:
                publish(channel, stop, published)
            finally:
                signal.alarm(0)
        except (
            av.error.FFmpegError,
            OSError,
            RuntimeError,
            EOFError,
            ValueError,
            IndexError,
            OverflowError,
        ) as exc:
            if stop.is_set():
                return
            if time.monotonic() - began >= 30:
                delay = 1
            _LOG.warning(
                "%s 转换中断 %s，%d 秒后重试", channel.name, type(exc).__name__, delay
            )
            stop.wait(delay)
            delay = min(15, delay * 2)


def main() -> None:
    """Linux 服务管理器按机位独立托管，单路解码或发布超时只会重启该路。"""
    import av

    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--channel", required=True)
    config = parser.parse_args()
    os.umask(0o077)
    av.logging.set_level(None)
    av.logging.set_libav_level(-8)
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    selected = [item for item in channels(config.config) if item.name == config.channel]
    if not selected:
        raise ValueError("机位未登记")
    supervise(selected[0], stop)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    try:
        main()
    except (OSError, ValueError, RuntimeError, TypeError, KeyError) as error:
        _LOG.error("启动或运行失败 %s", type(error).__name__)
        raise SystemExit(1) from None
