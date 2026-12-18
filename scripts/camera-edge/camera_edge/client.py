"""P0 同账号订阅。分析端按游标拉取最新快照，独立的本机媒体进程按需接收原画幅视频。"""

import asyncio
import json
import os
import re
import socket
import stat
import struct
import time
from collections.abc import AsyncGenerator
from dataclasses import dataclass, field
from fractions import Fraction
from pathlib import Path

from .config import private_dir, slug
from .decoder import MAX_AGE_NS


def request(runtime: Path, channel: str = "", after: str = "") -> tuple[dict[str, object], bytes]:
    """读取脱敏健康快照或指定通道的最新 BGR24 帧，服务离线或协议损坏时抛出 OSError。"""
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as client:
        client.settimeout(0.5)
        client.connect(str(runtime / "edge.sock"))
        client.sendall(json.dumps({"channel": channel, "after": after}).encode() + b"\n")
        with client.makefile("rb") as reader:
            try:
                doc = json.loads(reader.readline(131072))
            except ValueError:
                raise OSError("服务响应无效") from None
            if not isinstance(doc, dict):
                raise OSError("缺少响应头")
            length = doc.get("length", 0)
            if type(length) is not int or not 0 <= length <= 2_000_000:
                raise OSError("帧长度无效")
            payload = reader.read(length)
            if len(payload) != length:
                raise OSError("帧接收不完整")
            return doc, payload


@dataclass(frozen=True, slots=True)
class NativeFrame:
    """原画幅 I420 帧。独立的序号可跳号，代次和源时基与分析轨一致，禁止未遮挡外发。"""

    channel: str
    source: str
    epoch: str
    seq: int
    pts: int
    time_base: Fraction
    received_ns: int
    ready_ns: int
    width: int
    height: int
    pixels: bytes = field(repr=False)

    @property
    def age_ms(self) -> int:
        """从解复用收到源包开始计龄，供编码或交付前再次复核。"""
        return (time.monotonic_ns() - self.received_ns) // 1_000_000

    def header(self) -> bytes:
        """仅供边缘进程内部写入原画幅套接字，紧随其后是无行填充的三块 Y、U、V 平面。"""
        return json.dumps({
            "channel": self.channel, "source": self.source, "epoch": self.epoch, "seq": self.seq, "pts": self.pts,
            "time_base": [self.time_base.numerator, self.time_base.denominator], "received_ns": self.received_ns,
            "ready_ns": self.ready_ns, "width": self.width, "height": self.height, "format": "yuv420p",
        }, separators=(",", ":")).encode() + b"\n"


def native_length(width: int, height: int) -> int:
    """按授权尺寸推导紧凑 I420 的确切字节数，支持横竖屏，限制单路内存至 DCI 4K 档。"""
    if any(type(n) is not int or not 2 <= n <= 4096 or n % 2 for n in (width, height)) or width * height > 4096 * 2160:
        raise ValueError("原画幅尺寸不受支持")
    return width * height * 3 // 2


async def native_frames(runtime: Path, channel: str, source: str, size: tuple[int, int]) -> AsyncGenerator[NativeFrame]:
    """仅在授权媒体任务中消费一路。取消任务或 aclose 即退订，断流、过期和切代抛出 OSError。"""
    writer = None
    try:
        private_dir(runtime)
        path = runtime / "native.sock"
        info = path.lstat()
        if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise OSError
        width, height = size
        length = native_length(width, height)
        scope = {"channel": slug(channel), "source": slug(source), "width": width, "height": height}
        async with asyncio.timeout(1.5):
            reader, writer = await asyncio.open_unix_connection(path, limit=2048)
            peer = writer.get_extra_info("socket")
            if struct.unpack("iII", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1] != os.getuid():
                raise OSError
            writer.write(json.dumps(scope).encode() + b"\n")
            await writer.drain()
        prior: tuple[str, int, int, Fraction] | None = None
        while True:
            async with asyncio.timeout(1.5):
                meta = json.loads(await reader.readline())
                if (not isinstance(meta, dict) or meta.get("format") != "yuv420p"
                        or any(meta.get(k) != v for k, v in scope.items())):
                    raise OSError
                epoch, seq, pts, base = meta["epoch"], meta["seq"], meta["pts"], meta["time_base"]
                received, ready = meta["received_ns"], meta["ready_ns"]
                if (not isinstance(epoch, str) or not re.fullmatch("[A-Za-z0-9]{1,64}", epoch)
                        or type(seq) is not int or not 0 < seq < 2**63 or type(pts) is not int or abs(pts) >= 2**63
                        or not isinstance(base, list) or len(base) != 2
                        or not all(type(v) is int and 0 < v < 2**31 for v in base)
                        or type(received) is not int or type(ready) is not int
                        or not 0 < received <= ready <= time.monotonic_ns()):
                    raise OSError
                clock = Fraction(base[0], base[1])
                if prior and (epoch != prior[0] or seq <= prior[1] or pts <= prior[2] or clock != prior[3]):
                    raise OSError
                pixels = await reader.readexactly(length)
                if time.monotonic_ns() - received > MAX_AGE_NS:
                    raise OSError
                prior = epoch, seq, pts, clock
            yield NativeFrame(channel, source, epoch, seq, pts, clock, received, ready, width, height, pixels)
            del pixels
    except (OSError, ValueError, TypeError, KeyError, EOFError, RecursionError):
        raise OSError("本机原画幅订阅不可用") from None
    finally:
        if writer is not None:
            writer.close()
