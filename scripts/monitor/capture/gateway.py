"""每路独占一个仅回环可见的 go2rtc 进程。受控参数、匿名内存配置和脱敏状态沿用 #13。"""

import hashlib
import json
import os
import subprocess
import threading
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from .sources import Source

GATEWAY_HASH = "4446615151954aa0dd107f69f93cbc643058d891c685c02ac93c385c67c5b922"


def check_gateway(path: Path) -> None:
    """只启动已校验的 go2rtc v1.10.0 Linux amd64 发行文件。"""
    with path.open("rb") as file:
        if hashlib.file_digest(
            file, "sha256"
        ).hexdigest() != GATEWAY_HASH or not os.access(path, os.X_OK):
            raise ValueError("网关版本未通过校验")


def _watch(
    process: subprocess.Popen[bytes], ready: threading.Event, failures: set[str]
) -> None:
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
        if any(
            reason in message
            for reason in (
                b"401 unauthorized",
                b"403 forbidden",
                b"invalid token",
                b"invalid credential",
                b"user/pass not provided",
                b"wrong user/pass",
                b"wrong password",
                b"login failed",
            )
        ):
            failures.add("auth_required")
            process.terminate()
    ready.set()


@contextmanager
def gateway(binary: Path, source: Source, port: int, alias: str) -> Iterator[str]:
    """保持固定的私有流名，客户端重连不受相机换址影响，网关退出时立即释放。"""
    check_gateway(binary)
    address = f"127.0.0.1:{port}"
    data = {
        "app": {"modules": ["rtsp", "xiaomi"]},
        "api": {"listen": ""},
        "webrtc": {"listen": ""},
        "rtsp": {"listen": address, "default_query": "video"},
        "log": {"streams": "debug"},
        "streams": {alias: source.url},
        "xiaomi": {source.username: source.token},
    }
    with os.fdopen(os.memfd_create("camera-edge"), "wb") as config:
        config.write(json.dumps(data).encode())
        config.flush()
        fd = config.fileno()
        process = subprocess.Popen(
            [
                binary,
                "-config",
                '{"app":{"modules":["rtsp"]},"rtsp":{"listen":""}}',
                "-config",
                f"/proc/self/fd/{fd}",
            ],
            pass_fds=(fd,),
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            cwd="/",
            env={"GOMAXPROCS": "2"},
        )
    ready = threading.Event()
    failures: set[str] = set()
    watcher = threading.Thread(
        target=_watch, args=(process, ready, failures), daemon=True
    )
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
