"""按需将监控桥已遮挡的 H.264 送到本机 MediaMTX。只接受独立授权的机位。"""

import asyncio
import json
import logging
import os
import socket
import sqlite3
import stat
import struct
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from pathlib import Path

import av

from camera_edge import private_dir, read_private

from .bridge import _unique
from .live import Gateway
from .video import CLOCK, _Sink

_LOG = logging.getLogger(__name__)


def _permitted(gateway: Gateway, grant_file: Path, key: str) -> bool:
    """核对独立分发授权与工作台门店绑定。换绑、替换来源或撤销该文件均停发。"""
    access, bridge = gateway.access, gateway.bridge
    private_dir(grant_file.parent)
    grant = read_private(grant_file)
    sources = grant.get("sources")
    if (key not in bridge.views or bridge.install is not None or bridge.offline_heat
            or not isinstance(grant.get("binding"), str) or not grant["binding"]
            or not isinstance(sources, dict)
            or sources.get(key) != bridge.plan.channels[key].source):
        return False
    row = access._open().execute(
        "SELECT shop, binding FROM monitor_bindings WHERE origin=? AND id=?",
        (access.origin, grant["binding"])).fetchone()
    if not row:
        return False
    data = json.loads(row[1], object_pairs_hook=_unique)
    return (isinstance(data, dict) and data.get("shop") == row[0]
            and data.get("edgeShop") == bridge.plan.shop and data.get("gateway") == bridge.plan.gateway
            and data.get("socket") == access.path and data.get("install", False) is False
            and isinstance(data.get("channels"), list) and key in data["channels"])


async def _send(gateway: Gateway, grant_file: Path, key: str, writer: asyncio.StreamWriter) -> None:
    """一条订阅供所有 RTSP 客户端使用。保留源时间戳，慢读者只影响这条转发。"""
    peer = writer.get_extra_info("socket")
    if struct.unpack("3i", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1] != os.getuid():
        raise PermissionError
    if not gateway.bridge.authorized() or not _permitted(gateway, grant_file, key):
        raise PermissionError
    channel = gateway.bridge.plan.channels[key]
    sink = _Sink()
    loop = asyncio.get_running_loop()
    check_at = loop.time() + 1
    async with gateway.hub.watch(channel, False, lambda: True) as viewer:
        with av.open(sink, "w", format="mpegts", options={"flush_packets": "1"}) as container:
            video = container.add_mux_stream("h264", width=channel.size[0], height=channel.size[1])
            video.time_base = CLOCK
            while True:
                part = await viewer.next()
                if not gateway.bridge.authorized() or writer.is_closing():
                    return
                if loop.time() >= check_at:
                    if not _permitted(gateway, grant_file, key):
                        return
                    check_at = loop.time() + 1
                packet = av.Packet(part.data)
                packet.stream = video
                packet.time_base = CLOCK
                packet.pts = packet.dts = part.pts
                packet.is_keyframe = part.key
                container.mux(packet)
                writer.write(sink.take())
                async with asyncio.timeout(.4):
                    await writer.drain()


async def _relay(gateway: Gateway, grant_file: Path, key: str, path: Path) -> None:
    """仅在 MediaMTX 收到获准的读请求、创建本机套接字后订阅。"""
    failed = False
    while True:
        try:
            if path.exists():
                private_dir(path.parent)
                info = path.lstat()
                if not stat.S_ISSOCK(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                    raise PermissionError
                async with asyncio.timeout(.5):
                    _, writer = await asyncio.open_unix_connection(path)
                try:
                    await _send(gateway, grant_file, key, writer)
                finally:
                    writer.transport.abort()
            failed = False
        except (FileNotFoundError, BrokenPipeError, ConnectionRefusedError, ConnectionResetError):
            # 最后一位观看者断开后，点播源关闭并移除套接字。
            failed = False
        except (OSError, ValueError, RuntimeError, sqlite3.Error, av.error.FFmpegError) as error:
            # 分发失败不可中断本机 Web 监控，也不记录配置、凭据或像素。
            if not failed:
                _LOG.warning("局域网转发不可用 channel=%s error=%s", key, type(error).__name__)
            failed = True
        await asyncio.sleep(1 if failed else .25)


@asynccontextmanager
async def forward(gateway: Gateway, grant_file: Path) -> AsyncIterator[None]:
    """与当前监控代次共用生命周期，受限于明确配置的两个既有机位。"""
    runtime = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / "nfc-lan-rtsp"
    tasks = [asyncio.create_task(_relay(gateway, grant_file, key, runtime / f"{key}.sock"))
             for key in ("door", "area") if key in gateway.bridge.views]
    try:
        yield
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
