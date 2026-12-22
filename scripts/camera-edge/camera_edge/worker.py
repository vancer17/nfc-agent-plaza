"""单通道子进程。私有配置只经匿名管道传递，原生库与网关日志不进入公共输出。"""

import json
import os
import secrets
import signal
import socket
import subprocess
import sys
import threading
from collections.abc import Iterator
from contextlib import closing, contextmanager
from types import FrameType

from .archive import parse_archive, record
from .decoder import DETAIL_FLAG, SOURCE_FLAG, Frame, decode
from .native import NativeTap
from .sources import Source, parse_source, resolve, xiaomi_accounts


def send(event: str, **fields: object) -> None:
    """内部协议每个事件固定一行 JSON，帧事件后紧跟一张紧凑 BGR 图。"""
    print(json.dumps({"event": event, **fields}, separators=(",", ":")), flush=True)


def _watch(process: subprocess.Popen[bytes], ready: threading.Event, failures: set[str]) -> None:
    """读取网关自身的监听确认与明确鉴权错误，绝不转发可能含凭据的日志。"""
    if process.stdout is None:
        return
    for line in process.stdout:
        if b"[rtsp] listen" in line and b"INF" in line:
            ready.set()
        # go2rtc 也会自行重试。主动结束此代，避免上游重连被下游误判为连续视频。
        if b"[streams] retry=" in line:
            process.terminate()
        message = line.lower()
        if b"read udp" in message and b"i/o timeout" in message:
            failures.add("upstream_udp_timeout")
        if any(reason in message for reason in (
            b"401 unauthorized", b"403 forbidden", b"invalid token", b"invalid credential",
            b"user/pass not provided", b"wrong user/pass", b"wrong password", b"login failed",
        )):
            failures.add("auth_required")
            process.terminate()
    ready.set()


@contextmanager
def gateway(binary: str, source: Source) -> Iterator[str]:
    """每个通道、每次连接单独建立本地网关，录像和分析共享同一条上游。"""
    uri = resolve(source)
    alias = secrets.token_hex(32)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        address = f"127.0.0.1:{probe.getsockname()[1]}"
    modules = ["rtsp"]
    if source.kind == "xiaomi":
        modules.append("xiaomi")
    data = {
        "app": {"modules": modules}, "api": {"listen": ""}, "webrtc": {"listen": ""},
        "rtsp": {"listen": address, "default_query": "video"},
        "log": {"streams": "debug"}, "streams": {alias: uri}, "xiaomi": xiaomi_accounts([source]),
    }
    # 发行版会跳过来自回环接口的 RTSP 密码认证。流名只在同一服务的匿名管道内传递。
    with os.fdopen(os.memfd_create("camera-edge"), "wb") as config:
        config.write(json.dumps(data).encode())
        config.flush()
        fd = config.fileno()
        process = subprocess.Popen(
            [binary, "-config", '{"app":{"modules":["rtsp"]},"rtsp":{"listen":""}}',
             "-config", f"/proc/self/fd/{fd}"], pass_fds=(fd,),
            stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
            env={"GOMAXPROCS": "2"},
        )
    ready = threading.Event()
    failures: set[str] = set()
    watcher = threading.Thread(target=_watch, args=(process, ready, failures), daemon=True)
    watcher.start()
    try:
        if not ready.wait(4) or process.poll() is not None:
            raise OSError("gateway_start")
        yield f"rtsp://{address}/{alias}"
    finally:
        process.terminate()
        try:
            process.wait(timeout=1)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()
        watcher.join(timeout=1)
        if process.stdout:
            process.stdout.close()
        if "auth_required" in failures:
            raise PermissionError("auth_required")
        if "upstream_udp_timeout" in failures:
            raise OSError("upstream_udp_timeout")


def _decode(data: dict[str, object]) -> None:
    """处理帧率调节，向监督进程交付像素和同一次解码的时间戳。"""
    fps = int(str(data["fps"]))
    options = 0

    def control() -> None:
        """每个字节代表目标帧率与细节订阅状态，父进程退出时关闭本会话。"""
        nonlocal fps, options
        while command := sys.stdin.buffer.read(1):
            target = command[0] & ~(DETAIL_FLAG | SOURCE_FLAG)
            if 1 <= target <= 10:
                fps, options = target, command[0]
        os.killpg(os.getpgrp(), signal.SIGTERM)

    def rate() -> int:
        """返回当前生效的采样档位。"""
        return fps

    def wants_detail() -> bool:
        """在抽帧后读取当前订阅状态，避免未订阅时额外缩放。

        :returns: 本机是否需要高分辨率采样。
        """
        return bool(options & DETAIL_FLAG)

    def wants_source() -> bool:
        """检查独立的原尺寸分析订阅。

        :returns: 当前抽样是否额外交付原尺寸像素。
        """
        return bool(options & SOURCE_FLAG)

    def emit(frame: Frame) -> None:
        """按帧传输元数据和只读像素，保留接收及预处理时间。"""
        send("frame", pts=frame.pts, time_base=[frame.time_base.numerator, frame.time_base.denominator],
             width=frame.width, height=frame.height, codec=frame.codec, fps=fps,
             source_width=frame.source_width, source_height=frame.source_height,
             input_fps=frame.input_fps, video_bps=frame.video_bps, gop_seconds=frame.gop_seconds,
             recv_mono_ns=frame.recv_mono_ns, ready_mono_ns=frame.ready_mono_ns, detail=bool(frame.detail),
             source_pixels=bool(frame.source_pixels))
        sys.stdout.buffer.write(frame.pixels)
        if frame.detail:
            sys.stdout.buffer.write(frame.detail)
        if frame.source_pixels:
            sys.stdout.buffer.write(frame.source_pixels)
        sys.stdout.buffer.flush()

    source = data["source"]
    if not isinstance(source, dict):
        raise TypeError
    threading.Thread(target=control, daemon=True).start()
    tap = NativeTap(socket.socket(fileno=int(str(data["native_fd"]))), str(data["channel_id"]),
                    str(data["source_id"]), str(data["epoch"]))
    with closing(tap), gateway(str(data["binary"]), parse_source(source)) as url:
        send("connected", url=url)
        decode(url, rate, emit, send, tap.offer, wants_detail, wants_source)


def _archive(data: dict[str, object]) -> None:
    """独立录像子进程收到停止信号时请求完成当前分片。"""
    stopping = threading.Event()

    def finish(signum: int, frame: FrameType | None) -> None:
        """由分片循环处理退出，避免信号回调直接执行写盘。"""
        stopping.set()

    signal.signal(signal.SIGTERM, finish)
    config = data["archive"]
    if not isinstance(config, dict):
        raise TypeError
    record(parse_archive(config), str(data["name"]), str(data["url"]), send, stopping.is_set)


def main() -> None:
    """只在监督进程创建的独立会话中执行，错误以固定状态码上报。"""
    if os.getsid(0) != os.getpid():
        raise SystemExit(2)
    try:
        data = json.loads(sys.stdin.buffer.readline())
        if "archive" in data:
            _archive(data)
        else:
            _decode(data)
    except PermissionError:
        send("auth_required")
    except OSError as exc:
        codes = {"archive_mount", "archive_space", "archive_media", "archive_io",
                 "gateway_start", "upstream_udp_timeout"}
        send(str(exc) if str(exc) in codes else "media_error")
    except (ValueError, TypeError, KeyError, RuntimeError) as exc:
        send("worker_error", reason=type(exc).__name__)


if __name__ == "__main__":
    main()
