"""只读本机 MediaMTX 的 H.264/TCP。将原始 RTP 时间带过解码器，供页面按呈现时钟叠框。"""

import base64
import hashlib
import hmac
import socket
import struct
import time
from collections.abc import Iterator
from dataclasses import dataclass
from fractions import Fraction
from typing import BinaryIO

import av
from aiortc.codecs.h264 import H264PayloadDescriptor
from aiortc.rtp import RtpPacket

CLOCK = 90_000
MAX_UNIT = 12 * 1024 * 1024
START_CODE = b"\x00\x00\x00\x01"


@dataclass(frozen=True)
class Picture:
    """同一个实测帧的展开源时钟、收包时间和解码图像。"""

    ticks: int
    received: float
    frame: av.VideoFrame


class Sampler:
    """按源时钟分段抽取，等速源保留小幅抖动的帧；不合成缺测样本。"""

    def __init__(self, fps: int) -> None:
        self.fps = fps
        self._next = 0
        self._last: int | None = None
        self._interval = 0.0

    def take(self, elapsed: int) -> bool:
        """降采样每段仅取首帧。输入与目标近等速时允许提前四分之一周期。"""
        if self._last is not None:
            interval = elapsed - self._last
            if interval <= 0:
                return False
            self._interval = (
                interval
                if not self._interval
                else 0.8 * self._interval + 0.2 * interval
            )
        self._last = elapsed
        early = CLOCK // 4 if self._interval * self.fps >= CLOCK * 0.9 else 0
        slot = (elapsed * self.fps + early) // CLOCK
        if slot < self._next:
            return False
        self._next = slot + 1
        return True


def credentials(key: str, path: str, address: str) -> str:
    """与 gateway.mjs 的单路径读者匹配，不传摄像机账号给分析侧 RTP 读口。"""
    user = "vision-" + hashlib.sha256(path.encode()).hexdigest()[:24]
    password = hmac.digest(
        key.encode(), f"monitor/analytics/rtsp/{path}\n{address}".encode(), "sha256"
    ).hex()
    return base64.b64encode(f"{user}:{password}".encode()).decode()


def _response(stream: BinaryIO) -> tuple[dict[str, str], str]:
    """限定为网关正常响应，拒绝重定向。异常不包含信令及凭据。"""
    if not stream.readline(1024).startswith(b"RTSP/1.0 200 "):
        raise ConnectionError("本机网关未就绪或已拒绝该路径")
    headers = {}
    for _ in range(64):
        line = stream.readline(8192)
        if line == b"\r\n":
            break
        if not line or b":" not in line:
            raise ConnectionError("无效网关消息")
        name, value = line.decode().split(":", 1)
        headers[name.strip().lower()] = value.strip()
    else:
        raise ConnectionError("响应头过长")
    size = int(headers.get("content-length", 0))
    if not 0 <= size <= 65536:
        raise ConnectionError("无效信令长度")
    return headers, stream.read(size).decode()


def _video(sdp: str) -> tuple[str, bytes]:
    """只选 H.264 视频轨，解码前补入网关 SDP 中的 SPS/PPS。"""
    for section in sdp.replace("\r", "").split("\nm="):
        if not section.startswith("video ") or "H264/90000" not in section.upper():
            continue
        track, extra = "", b""
        for line in section.splitlines():
            if line.startswith("a=control:"):
                track = line.removeprefix("a=control:")
            if "sprop-parameter-sets=" in line:
                value = line.split("sprop-parameter-sets=", 1)[1].split(";")[0]
                extra = b"".join(
                    START_CODE + base64.b64decode(p.strip(), validate=True)
                    for p in value.split(",")
                )
        if track and "\n" not in track:
            return track, extra
    raise ValueError("分析仅支持 H.264 视频轨")


def _rtp(
    sock: socket.socket, stream: BinaryIO, path: str, basic: str
) -> Iterator[tuple[RtpPacket, bytes]]:
    """仅向回环地址协商 interleaved TCP，控制响应和媒体交错到达时分别处理。"""
    url = f"rtsp://127.0.0.1:{sock.getpeername()[1]}/{path}"
    seq = 0

    def send(method: str, target: str, headers: str = "") -> None:
        """向当前连接发送不落日志的请求。"""
        nonlocal seq
        seq += 1
        sock.sendall(
            (
                f"{method} {target} RTSP/1.0\r\nCSeq: {seq}\r\n"
                f"Authorization: Basic {basic}\r\n{headers}\r\n"
            ).encode()
        )

    send("DESCRIBE", url, "Accept: application/sdp\r\n")
    _, sdp = _response(stream)
    track, extra = _video(sdp)
    target = track if track.startswith(url + "/") else url + "/" + track
    send("SETUP", target, "Transport: RTP/AVP/TCP;unicast;interleaved=0-1\r\n")
    reply, _ = _response(stream)
    session = "Session: " + reply["session"].split(";")[0] + "\r\n"
    send("PLAY", url + "/", session)
    _response(stream)
    keepalive = time.monotonic() + 20
    while True:
        if time.monotonic() >= keepalive:
            send("OPTIONS", url, session)
            keepalive = time.monotonic() + 20
        if stream.peek(1)[:1] != b"$":
            _response(stream)
            continue
        _, channel, size = struct.unpack("!BBH", stream.read(4))
        data = stream.read(size)
        if len(data) != size:
            raise ConnectionError("视频已中断")
        if channel == 0:
            yield RtpPacket.parse(data), extra


def pictures(sock: socket.socket, path: str, basic: str) -> Iterator[Picture]:
    """按 RTP marker 组帧并还原 32 位回绕；丢包、时钟跳变、编码切换触发换代。"""
    codec = av.CodecContext.create("h264", "r")
    codec.thread_count = 1
    data = bytearray()
    stamp, seq, ssrc, ticks, started = None, None, None, 0, False
    with sock.makefile("rb") as stream:
        for rtp, extra in _rtp(sock, stream, path, basic):
            if seq is not None and (
                rtp.ssrc != ssrc or rtp.sequence_number != (seq + 1) % 65536
            ):
                raise ValueError("采集代次中断")
            seq, ssrc = rtp.sequence_number, rtp.ssrc
            if not data:
                received = time.monotonic()
                if stamp is None:
                    ticks = rtp.timestamp
                    if extra:
                        codec.extradata = extra
                else:
                    delta = (rtp.timestamp - stamp) % 2**32
                    if delta > 3 * CLOCK:
                        raise ValueError("源时钟跳变或包含 B 帧")
                    ticks += delta
                stamp = rtp.timestamp
            elif stamp != rtp.timestamp:
                raise ValueError("不完整的视频帧")
            data.extend(H264PayloadDescriptor.parse(rtp.payload)[1])
            if len(data) > MAX_UNIT:
                raise ValueError("编码帧超限")
            if not rtp.marker:
                continue
            if not started:
                started = any(n and n[0] & 31 == 5 for n in data.split(START_CODE))
                if not started:
                    data.clear()
                    continue
            packet = av.Packet(bytes(data))
            data.clear()
            packet.pts = packet.dts = ticks
            packet.time_base = Fraction(1, CLOCK)
            for frame in codec.decode(packet):
                if (
                    frame.pts != ticks
                    or frame.is_corrupt
                    or frame.decode_error_flags
                    or frame.width * frame.height > 4096 * 2160
                ):
                    raise ValueError("无效的解码帧或帧时钟")
                yield Picture(ticks, received, frame)
