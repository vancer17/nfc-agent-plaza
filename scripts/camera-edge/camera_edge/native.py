"""解码进程内的原画幅分支。同一代只接收监督进程移交的已授权本机连接，绝不阻塞分析输出。"""

import socket
import threading
from contextlib import suppress
from fractions import Fraction
from time import monotonic_ns

import av

from .client import NativeFrame, native_length
from .decoder import MAX_AGE_NS

type _Pending = tuple[av.VideoFrame, int, int, Fraction, int]  # 引用、独立序号、PTS、时基、收包时刻。


def i420(frame: av.VideoFrame) -> bytes:
    """保留原始画幅，去除 FFmpeg 行对齐填充；常见的 YUV420P 来源无需颜色转换。"""
    length = native_length(frame.width, frame.height)
    if frame.format.name != "yuv420p":
        frame = frame.reformat(format="yuv420p", threads=1)
    rows: list[memoryview] = []
    for plane in frame.planes:
        data = memoryview(plane)
        stride, width = plane.line_size, plane.width
        if stride < width:
            raise ValueError("原画幅平面布局不受支持")
        if stride == width:
            rows.append(data[:width * plane.height])
        else:
            rows.extend(data[y * stride:y * stride + width] for y in range(plane.height))
    pixels = b"".join(rows)
    if len(pixels) != length:
        raise ValueError("原画幅平面长度异常")
    return pixels


class NativeTap:
    """每代一个本机分支，首个订阅才启动发送线程。至多一帧在途、一帧待发，慢读者自动断开。"""

    def __init__(self, control: socket.socket, channel: str, source: str, epoch: str) -> None:
        """私有控制管道只传递连接描述符和负载档位，任何像素均不经过控制管道。"""
        self.control = control
        control.setblocking(False)
        self.channel, self.source, self.epoch = channel, source, epoch
        self._peer: socket.socket | None = None
        self._pending: _Pending | None = None
        self._condition = threading.Condition()
        self._thread: threading.Thread | None = None
        self._stopped = False
        self._seq = 0
        self._limited = False
        self._due: Fraction | None = None

    def _drop(self, peer: socket.socket) -> None:
        """持锁清理旧连接。上一位读者超时不能误关新订阅。"""
        if self._peer is peer:
            self._peer = None
            self._pending = None
        with suppress(OSError):
            peer.shutdown(socket.SHUT_RDWR)
        peer.close()

    def close(self) -> None:
        """工作进程退出时停止独立发送，立即释放帧引用和本机描述符。"""
        self.control.close()
        with self._condition:
            self._stopped = True
            if self._peer is not None:
                self._drop(self._peer)
            self._condition.notify()
        if self._thread:
            self._thread.join(timeout=.5)

    def _command(self) -> None:
        """仅从私有管道接受监督进程核准的连接。每帧最多消费一条，避免订阅风暴占用采集线程。"""
        try:
            data, descriptors, _, _ = socket.recv_fds(self.control, 1, 1)
        except BlockingIOError:
            return
        with self._condition:
            if descriptors:
                if self._peer:
                    self._drop(self._peer)
                self._peer = socket.socket(fileno=descriptors[0])
                self._peer.set_inheritable(False)
                self._peer.settimeout(.3)
                if self._thread is None:
                    sender = threading.Thread(target=self._send, daemon=True)
                    sender.start()
                    self._thread = sender
            if data not in (b"\x00", b"\x01") and self._peer:
                self._drop(self._peer)
            self._limited, self._due = data == b"\x01", None

    def offer(self, frame: av.VideoFrame, pts: int, base: Fraction) -> None:
        """仅在时钟校验通过后调用。按源 PTS 保留节奏，一级压力限至每秒十帧，不补帧。"""
        self._seq += 1
        try:
            self._command()
        except (OSError, RuntimeError, ValueError):
            # 预览资源不足或消费者故障时继续常规解码、抽帧和分析。
            with self._condition:
                if self._peer:
                    self._drop(self._peer)
            return
        if self._peer is None:
            return
        received = frame.opaque
        if not isinstance(received, int) or not 0 <= monotonic_ns() - received <= MAX_AGE_NS:
            return
        if self._limited:
            current = pts * base
            if self._due is not None and current < self._due:
                return
            self._due = current + Fraction(1, 10)
        with self._condition:
            if self._peer:
                self._pending = frame, self._seq, pts, base, received
                self._condition.notify()

    def _send(self) -> None:
        """独立打包和发送。超时或帧过期时中断整个订阅，防止接收端把半帧解释为新帧。"""
        while True:
            with self._condition:
                while self._pending is None and not self._stopped:
                    self._condition.wait()
                if self._stopped:
                    return
                peer, pending = self._peer, self._pending
                self._pending = None
            if peer is not None and pending is not None:
                try:
                    self._write(peer, pending)
                except (OSError, TypeError, ValueError, RuntimeError, av.FFmpegError):
                    with self._condition:
                        self._drop(peer)
            del pending

    def _write(self, peer: socket.socket, pending: _Pending) -> None:
        """从当前一张源帧构造受限帧头，避免拷贝与本机订阅无关的媒体和设备信息。"""
        frame, seq, pts, base, received = pending
        pixels = i420(frame)
        ready = monotonic_ns()
        if not 0 <= ready - received <= MAX_AGE_NS:
            raise OSError
        packet = NativeFrame(self.channel, self.source, self.epoch, seq, pts, base, received,
                             ready, frame.width, frame.height, pixels)
        peer.sendall(packet.header())
        peer.sendall(packet.pixels)
