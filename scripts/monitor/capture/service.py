"""门店小米采流服务。每路独立连接与恢复，材料保留在私有目录，向本机媒体网关提供固定 RTSP 端点。"""

from __future__ import annotations

import argparse
import json
import logging
import os
import re
import signal
import stat
import subprocess
import tempfile
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import TYPE_CHECKING
from urllib.parse import urlsplit

if TYPE_CHECKING:
    import av

from .gateway import check_gateway, gateway
from .inventory import InventoryError, fetch_inventory, inventory_key, refreshed_source
from .network import normalize_mac, verify_network
from .sources import parse_source

_LOG = logging.getLogger("plaza.capture")


@dataclass(frozen=True, slots=True)
class Route:
    """端口及私有流名在跨重连期间稳定，登记 MAC 需与设备清单、直连邻居同时一致。"""

    port: int
    path: str = field(repr=False)
    mac: str = field(repr=False)


def read_private(path: Path, limit: int = 65536) -> dict:
    """用同一描述符确认归属、权限、大小和文件类型，不读取设备或符号链接。"""
    if type(limit) is not int or limit <= 0:
        raise ValueError("配置大小限制无效")
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
            or info.st_nlink != 1
        ):
            raise PermissionError("非私有文件")
        raw = stream.read(limit + 1)
        if len(raw) > limit:
            raise ValueError("配置过大")
    obj = json.loads(raw)
    if not isinstance(obj, dict):
        raise TypeError("配置不是对象")
    return obj


def routes(root: Path) -> dict[str, Route]:
    """拒绝路径穿越、重复机位和不受信任的目标端口。"""
    info = root.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise PermissionError("非私有目录")
    config = read_private(root / "routes.json")
    if len(config) > 9:
        raise ValueError("最多允许 9 个小米机位")
    result = {}
    for name, record in config.items():
        if not re.fullmatch("[a-zA-Z0-9_-]{1,64}", name) or not isinstance(
            record, dict
        ):
            raise ValueError("机位配置无效")
        port = record["port"]
        alias = record["path"]
        if (
            type(port) is not int
            or not 1024 <= port <= 65535
            or not re.fullmatch("[0-9a-f]{64}", alias)
        ):
            raise ValueError("端口或别名无效")
        route = Route(port, alias, normalize_mac(record["mac"]))
        if any(
            route.port == r.port or route.mac == r.mac or route.path == r.path
            for r in result.values()
        ):
            raise ValueError("一个端口、别名或物理设备不能重复登记")
        result[name] = route
    return result


@dataclass(slots=True, repr=False)
class _Listing:
    """查询中不移除。有新授权的机位无需等待其他账号的云端超时。"""

    lock: threading.Lock = field(default_factory=threading.Lock)
    expires: float = float("inf")
    queried: float = 0
    devices: object = None
    error: str = ""


class Inventory:
    """同一账号同一授权的在途查询合并，成功和失败均短期缓存，避免离线重试风暴。"""

    def __init__(self, binary: Path):
        self.binary = binary
        self.lock = threading.Lock()
        self.cache: dict[str, _Listing] = {}

    def candidate(
        self, original: dict, route: Route, *, connected_at: float = 0
    ) -> dict:
        """先匹配账号、地区、设备、型号、镜头和登记 MAC，再允许地址进入网络核验。"""
        key = inventory_key(original)
        with self.lock:
            now = time.monotonic()
            self.cache = {k: v for k, v in self.cache.items() if v.expires > now}
            entry = self.cache.setdefault(key, _Listing())
        with entry.lock:
            # 已确认供帧后发生断流，旧地址即使还在缓存期内也需重查。
            if entry.queried <= connected_at:
                entry.expires = float("inf")
                try:
                    entry.devices = fetch_inventory(self.binary, original)
                    entry.error = ""
                except InventoryError as exc:
                    entry.devices = None
                    entry.error = exc.code
                entry.queried = time.monotonic()
                entry.expires = entry.queried + 30
            devices, error = entry.devices, entry.error
        if error:
            raise InventoryError(error)
        candidate, mac = refreshed_source(devices, original)
        if mac != route.mac:
            raise InventoryError("mac_conflict")
        return candidate


def commit(path: Path, before: dict, after: dict) -> None:
    """只在连续实测供帧后原子换址，拒绝覆盖管理员并发更新的授权。"""
    if read_private(path) != before:
        raise InventoryError("binding_changed")
    if before == after:
        return
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as fp:
        tmp = Path(fp.name)
        try:
            fp.write(json.dumps(after).encode())
            fp.flush()
            os.fsync(fp.fileno())
            if read_private(path) != before:
                raise InventoryError("binding_changed")
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)
    directory = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(directory)
    finally:
        os.close(directory)


def warmup(
    stream: av.container.InputContainer, video: av.video.stream.VideoStream
) -> None:
    """候选需实际解码出关键帧及连续递增的帧时间，预热后只监测压缩包。"""
    deadline = time.monotonic() + 16
    previous = None
    count = 0
    video.codec_context.thread_count = 1
    for frame in stream.decode(video):
        if time.monotonic() > deadline:
            break
        if frame.is_corrupt or frame.pts is None:
            previous = None
            count = 0
            continue
        stamp = float(frame.pts * frame.time_base)
        if previous is None or not 0 < stamp - previous < 3:
            count = 1 if frame.key_frame else 0
        else:
            count += 1
        previous = stamp if count else None
        if count >= 5:
            return
    raise InventoryError("warmup_failed")


@dataclass(slots=True)
class PacketProgress:
    """用非损坏包的时间戳监测进度。允许短时丢失、乱序以及 RTP 32 位时钟回绕。"""

    advanced_at: float
    latest: int | None = None

    def observe(self, packet: av.Packet, now: float) -> None:
        """持续两个读超时周期无进展才重连，避免 B 帧重排或偶发坏包触发重拉。"""
        stamp = packet.pts if packet.pts is not None else packet.dts
        if (
            not packet.is_corrupt
            and stamp is not None
            and (
                self.latest is None or 0 < (stamp - self.latest) % (1 << 32) < (1 << 31)
            )
        ):
            self.latest = stamp
            self.advanced_at = now
        if now - self.advanced_at >= 16:
            raise InventoryError("media_stalled")


def serve_channel(
    name: str,
    root: Path,
    route: Route,
    pool: Inventory,
    stopped: threading.Event,
    source_root: Path | None = None,
) -> None:
    """独立的每路重连循环；路由与可写设备来源目录分别挂载，媒体失败只替换该路网关。"""
    import av

    path = (source_root or root) / (name + ".source.json")
    delay = 1
    connected_at = 0
    while not stopped.is_set():
        try:
            original = read_private(path)
            candidate = pool.candidate(original, route, connected_at=connected_at)
            source = parse_source(candidate)
            address = urlsplit(source.url).hostname or ""
            verify_network(address, route.mac)
            if stopped.is_set():
                return
            with (
                gateway(pool.binary, source, route.port, route.path) as url,
                av.open(
                    url,
                    format="rtsp",
                    timeout=(16, 8),
                    options={
                        "rtsp_transport": "tcp",
                        "allowed_media_types": "video",
                        "analyzeduration": "500000",
                        "probesize": "262144",
                    },
                ) as stream,
            ):
                if not stream.streams.video:
                    raise InventoryError("missing_video")
                video = stream.streams.video[0]
                warmup(stream, video)
                verify_network(address, route.mac)
                if stopped.is_set():
                    return
                commit(path, original, candidate)
                codec = video.codec_context
                _LOG.info(
                    "机位 %s 供帧正常 %s %dx%d 含B帧=%s 换址=%s",
                    name,
                    codec.name,
                    codec.width,
                    codec.height,
                    codec.has_b_frames,
                    original != candidate,
                )
                delay = 1
                checked = connected_at = time.monotonic()
                progress = PacketProgress(connected_at)
                for packet in stream.demux(video):
                    if stopped.is_set():
                        return
                    if not packet.size:
                        break
                    now = time.monotonic()
                    progress.observe(packet, now)
                    if now - checked >= 3:
                        if read_private(path) != candidate:
                            raise InventoryError("binding_changed")
                        checked = now
                raise InventoryError("stream_ended")
        except InventoryError as exc:
            reason = exc.code
        except (
            ValueError,
            OSError,
            TypeError,
            LookupError,
            AttributeError,
            RuntimeError,
            subprocess.SubprocessError,
            av.error.FFmpegError,
        ) as exc:
            # 第三方库异常正文可能含私有 URI，仅允许固定原因码。
            reason = (
                str(exc)
                if str(exc)
                in (
                    "auth_required",
                    "gateway_start",
                    "upstream_udp_timeout",
                    "neighbor_unconfirmed",
                    "routed_network",
                    "tunnel_route",
                )
                else type(exc).__name__
            )
        if stopped.is_set():
            return
        if reason == "auth_required":
            delay = 60
        _LOG.warning("机位 %s 重试原因=%s 等待=%ds", name, reason, delay)
        stopped.wait(delay)
        delay = min(60, delay * 2)


def main() -> None:
    """仅从参数获取非敏感路径，运行时可使用 systemd 的控制组统一停止子进程。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--sources", type=Path)
    parser.add_argument("--gateway", type=Path, required=True)
    args = parser.parse_args()
    os.umask(0o077)
    stopped = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stopped.set())
    configured = routes(args.config)
    if not configured:
        # 仅使用标准摄像头时保持待机，不检查小米网关或启动采流进程。
        stopped.wait()
        return
    import av

    av.logging.set_level(None)
    av.logging.set_libav_level(-8)
    binary = args.gateway.resolve(strict=True)
    check_gateway(binary)
    pool = Inventory(binary)
    threads = [
        threading.Thread(
            target=serve_channel,
            args=(name, args.config, route, pool, stopped, args.sources),
            name="capture-" + name,
            daemon=True,
        )
        for name, route in configured.items()
    ]
    for thread in threads:
        thread.start()
    while not stopped.wait(1):
        if not all(t.is_alive() for t in threads):
            raise RuntimeError("采流线程异常退出")
    for thread in threads:
        thread.join(timeout=2)


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    try:
        main()
    except (OSError, ValueError, KeyError, TypeError, RuntimeError) as error:
        _LOG.error(
            "采流服务不可用，请检查私有目录、配置和网关版本 %s", type(error).__name__
        )
        raise SystemExit(1) from None
