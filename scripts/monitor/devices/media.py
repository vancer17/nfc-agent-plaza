"""标准摄像头与录像机的只读视频接入。由本机 MediaMTX 首个读者按需唤起，参数不携带地址与口令。"""

from __future__ import annotations

import base64
import fcntl
import json
import os
import signal
import subprocess
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Iterator
from urllib.parse import quote, urlsplit, urlunsplit

import av

from ..capture.service import read_private
from ..live.encoder import Channel, publish
from ..site_config import _write
from .transport import pinned


class MediaError(ValueError):
    """供工作台显示的固定提示，不带上游返回的诊断和媒体地址。"""


def quiet() -> None:
    """FFmpeg 可能记录设备 URI，禁止将底层日志打印到容器。"""
    av.logging.set_level(None)
    av.logging.set_libav_level(-8)


def with_credentials(uri: str, device: dict) -> str:
    """只对已核验设备的媒体端点绑定该设备自己的授权。"""
    if not device["username"]:
        return uri
    parts = urlsplit(uri)
    user = quote(device["username"], safe="")
    password = quote(device["password"], safe="")
    return urlunsplit(parts._replace(netloc=f"{user}:{password}@{parts.netloc}"))


@contextmanager
def _open(url: str) -> Iterator[av.container.InputContainer]:
    """只允许 RTSP/TCP 静音视频，限制开流、读帧和解码资源。"""
    options = {
        "allowed_media_types": "video", "rtsp_transport": "tcp",
        "analyzeduration": "800000", "probesize": "524288",
        "protocol_whitelist": "tcp,tls,rtsp,rtsps",
    }
    with pinned(url) as (bound, ticket):
        options["user_agent"] = ticket
        with av.open(bound, format="rtsp", timeout=(5, 5), options=options) as media:
            yield media


def _sample(url: str, preview: bool) -> dict:
    """读取少量连续帧。只在商户点选预览时生成单张缩略图，不落盘。"""
    with _open(url) as source:
        video = source.streams.video[0]
        codec = video.codec_context
        codec.thread_count = 1
        codec.thread_type = "SLICE"
        if codec.name not in ("h264", "hevc"):
            raise MediaError("该通道需提供 H.264 或 H.265 视频。")
        if not 0 < codec.width * codec.height <= 4096 * 2160:
            raise MediaError("视频尺寸不受支持，请选择较低分辨率的码流。")
        good = 0
        for frame in source.decode(video):
            if frame.is_corrupt:
                continue
            good += 1
            if good < 3:
                continue
            fps = max(1, min(60, round(float(video.average_rate or video.guessed_rate or 20))))
            result = dict(codec="h265" if codec.name == "hevc" else "h264",
                          fps=fps, width=frame.width, height=frame.height,
                          convert=bool(codec.has_b_frames or codec.name != "h264" or frame.format.name not in ("yuv420p", "yuvj420p")))
            if preview:
                import cv2

                scale = min(1, 720 / max(frame.width, frame.height))
                image = frame.reformat(width=max(2, int(frame.width * scale)), height=max(2, int(frame.height * scale)), format="bgr24")
                ok, data = cv2.imencode(".jpg", image.to_ndarray(), [cv2.IMWRITE_JPEG_QUALITY, 78])
                if not ok or len(data) > 512000:
                    raise MediaError("暂时无法生成预览。")
                result["image"] = "data:image/jpeg;base64," + base64.b64encode(data).decode("ascii")
            return result
    raise MediaError("未收到可解码的视频，请检查通道。")


def sample(url: str, preview: bool = False, timeout: float = 10) -> dict:
    """在短命子进程中限时解码，防止异常媒体阻塞管理服务，地址通过匿名管道传递。"""
    try:
        process = subprocess.run(
            [sys.executable, "-B", "-m", __name__, "sample"], input=json.dumps([url, preview]).encode(),
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=timeout, check=True,
        )
        reply = json.loads(process.stdout)
    except (subprocess.SubprocessError, ValueError) as error:
        raise MediaError("读取视频超时或格式不支持，请检查设备连接和可用会话数量。") from error
    if "error" in reply:
        raise MediaError(reply["error"])
    return reply


@contextmanager
def _capacity(folder: Path, prefix: str, count: int) -> Iterator[None]:
    """跨按需进程共享资源预算，已在运行的通道优先；进程退出后内核释放锁。"""
    for index in range(count):
        with (folder / f"{prefix}-{index}.lock").open("a") as lock:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                continue
            yield
            return
    raise MediaError("本机视频处理资源暂时不足。")


def _forward(job: dict, progress) -> None:
    """兼容 H.264 直接重封装。H.265 原流亦只拉一次，转换任务只读取本机副本。"""
    with _open(job["source"]) as source:
        video = source.streams.video[0]
        codec = video.codec_context
        if (codec.width, codec.height, codec.name) != (
            job["width"], job["height"], "hevc" if job["codec"] == "h265" else "h264"
        ):
            raise MediaError("设备画面配置已变化，请重新核验。")
        with av.open(job["destination"], "w", format="rtsp", options={"rtsp_transport": "tcp"}, timeout=(5, 6)) as output:
            track = output.add_stream_from_template(video)
            output.start_encoding()
            next_dts = None
            for packet in source.demux(video):
                if not packet.size:
                    continue
                if next_dts is None:
                    if not packet.is_keyframe:
                        continue
                    # RTP 首个关键帧常没有时间戳，采用会话相对零点，保留解码所需的关键帧。
                    if packet.pts is None:
                        packet.pts = 0
                if packet.pts is None:
                    continue
                duration = packet.duration or round(1 / (job["fps"] * video.time_base))
                if packet.dts is None:
                    # 含 B 帧时初始 PTS 并不单调，只为尚未推导出 DTS 的包补齐解码顺序。
                    if next_dts is None:
                        next_dts = packet.pts - codec.reorder_depth * duration
                    packet.dts = min(next_dts, packet.pts)
                next_dts = packet.dts + duration
                packet.stream = track
                output.mux(packet)
                progress()


def _run(path: Path) -> None:
    """按需任务最多尝试一次连接，失败退避。认证拒绝后等待重新授权。"""
    import threading

    job = read_private(path)
    status = path.with_suffix(".status")
    if status.exists():
        old = read_private(status)
        if old["status"] == "auth" or old.get("retry", 0) > time.time():
            return
    stopped = threading.Event()
    last = 0.0

    def stop(*_: object) -> None:
        """最后一名读者离开时只断开本路。"""
        stopped.set()

    def progress() -> None:
        """用输出帧更新有时限的在线状态，空闲通道不保持上游连接。"""
        nonlocal last
        if stopped.is_set():
            raise InterruptedError
        if time.monotonic() - last > 3:
            last = time.monotonic()
            _write(status, {"status": "ready", "at": time.time()})

    signal.signal(signal.SIGINT, stop)
    signal.signal(signal.SIGTERM, stop)
    try:
        if job["convert"]:
            with _capacity(path.parent, "encode", job["maxEncoders"]):
                publish(
                    Channel(path.stem, job["source"], job["destination"], job["fps"]), stopped, progress,
                    expected_size=(job["width"], job["height"]),
                )
        else:
            with _capacity(path.parent, "input", job["maxInputs"]):
                _forward(job, progress)
    except Exception as error:
        if not stopped.is_set():
            state = "auth" if isinstance(error, av.HTTPUnauthorizedError) else "offline"
            _write(status, {"status": state, "at": time.time(), "retry": time.time() + 15})
            print(f"标准视频源暂停 {path.stem} {type(error).__name__}", file=sys.stderr, flush=True)


if __name__ == "__main__":
    os.umask(0o077)
    quiet()
    if sys.argv[1] == "sample":
        try:
            print(json.dumps(_sample(*json.load(sys.stdin))))
        except MediaError as failure:
            print(json.dumps({"error": str(failure)}))
        except av.HTTPUnauthorizedError:
            print(json.dumps({"error": "设备拒绝授权，请确认视频只读账号。"}))
        except Exception:
            print(json.dumps({"error": "无法读取视频，请核对通道、只读账号和连接数。"}))
    else:
        try:
            _run(Path(sys.argv[1]))
        except Exception as failure:
            print("视频任务启动失败 " + type(failure).__name__, file=sys.stderr)
            sys.exit(1)
