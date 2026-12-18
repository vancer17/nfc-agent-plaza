"""门店摄像头归档。独立进程在授权外接卷上复制压缩视频，采集和分析不依赖此模块。"""

from __future__ import annotations

import fcntl
import hashlib
import io
import json
import os
import re
import stat
import time
import uuid
from collections.abc import Buffer, Callable, Iterator
from contextlib import ExitStack, contextmanager, suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from urllib.parse import urlsplit

import av

# 约五分钟后，在下一个关键帧处分段。
_SEGMENT_SECONDS = 300
# 单段最大 1 GB，限制异常码率和关键帧长期缺失时的写入量。
_MAX_SEGMENT = 1_000_000_000
# 给校验清单和目录开销预留空间。
_OVERHEAD = 8192
# 所有子目录相对已核验卷打开，禁止跟随软链接。
_DIRECTORY = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


@dataclass(frozen=True)
class ArchiveConfig:
    """经显式授权的目标卷、归档总配额和整卷最低空闲量，容量单位为字节。"""

    mount: Path
    uuid: str
    filesystem: str
    quota_bytes: int
    reserve_bytes: int


class _Fault(OSError):
    """可向上层报告的固定错误码，不携带媒体地址、卷号和设备路径。"""


def parse_archive(data: dict[str, object]) -> ArchiveConfig:
    """严格校验独立授权与卷标识，未授权、路径不明确或配额无效即拒绝。"""
    if (not isinstance(data, dict) or data.get("authorized") is not True or
            data.keys() - {"authorized", "mount", "uuid", "filesystem", "quota_bytes", "reserve_bytes"}):
        raise ValueError("archive_authorization")
    mount, volume, fs = data.get("mount"), data.get("uuid"), data.get("filesystem")
    if (not isinstance(mount, str) or not re.fullmatch(r"/[^/\x00-\x1f][^\x00-\x1f]*", mount)
            or ".." in Path(mount).parts or str(Path(mount)) != mount
            or not isinstance(volume, str) or not re.fullmatch(r"(?=.{8,64}$)[0-9A-Fa-f]+(?:-[0-9A-Fa-f]+)*", volume)
            or not isinstance(fs, str) or not re.fullmatch(r"[a-z0-9._-]{1,32}", fs)):
        raise ValueError("archive_volume")
    quota = data.get("quota_bytes", 750_000_000_000)
    reserve = data.get("reserve_bytes", 500_000_000_000)
    if type(quota) is not int or quota <= _OVERHEAD or type(reserve) is not int or reserve <= 0:
        raise ValueError("archive_limits")
    return ArchiveConfig(Path(mount), volume, fs, quota, reserve)


def _mount_id(fd: int) -> str:
    """读取已打开目录在当前挂载命名空间的挂载编号。"""
    for line in Path(f"/proc/self/fdinfo/{fd}").read_text().splitlines():
        if line.startswith("mnt_id:"):
            return line.split()[1]
    raise _Fault("archive_mount")


def _validate_volume(config: ArchiveConfig, fd: int) -> None:
    """绑定块设备 UUID、挂载路径、文件系统和目录句柄，拒绝根分区和已脱离的挂载。"""
    device = os.stat(Path("/dev/disk/by-uuid") / config.uuid)
    dev = os.fstat(fd).st_dev
    if not stat.S_ISBLK(device.st_mode) or device.st_rdev != dev or dev == os.stat("/").st_dev:
        raise _Fault("archive_mount")
    mount_id = _mount_id(fd)
    path = str(config.mount).replace("\\", r"\134").replace(" ", r"\040")
    with Path("/proc/self/mountinfo").open(errors="surrogateescape") as mounts:
        for line in mounts:
            before, _, after = line.partition(" - ")
            columns = before.split()
            if columns[0] == mount_id:
                if (columns[3] == "/" and columns[4] == path and after.split()[0] == config.filesystem
                        and "rw" in columns[5].split(",")):
                    return
                break
    raise _Fault("archive_mount")


@contextmanager
def _directory(config: ArchiveConfig) -> Iterator[int]:
    """先核验外接卷，再逐级创建专用目录；持有的句柄在卸载后不会指向系统盘。"""
    with ExitStack() as handles:
        try:
            fd = os.open(config.mount, _DIRECTORY)
            handles.callback(os.close, fd)
            _validate_volume(config, fd)
            mount_id = _mount_id(fd)
            for part in ("nfc-agent-plaza", "camera-edge"):
                with suppress(FileExistsError):
                    os.mkdir(part, mode=0o700, dir_fd=fd)
                fd = os.open(part, _DIRECTORY, dir_fd=fd)
                handles.callback(os.close, fd)
                if _mount_id(fd) != mount_id:
                    raise _Fault("archive_mount")
        except OSError:
            raise _Fault("archive_mount") from None
        yield fd


def _space(directory: int, config: ArchiveConfig) -> int:
    """在目录锁内累计所有通道的用量和未提交段的保留量，返回本段可写上限。"""
    used = pending = 0
    with os.scandir(directory) as entries:
        for item in entries:
            info = item.stat(follow_symlinks=False)
            if not stat.S_ISREG(info.st_mode):
                raise _Fault("archive_mount")
            used += info.st_size
            if item.name.endswith(".part"):
                pending += max(0, _MAX_SEGMENT - info.st_size) + _OVERHEAD
    free = _free(directory) - config.reserve_bytes
    limit = min(config.quota_bytes - used, free) - pending - _OVERHEAD
    if limit <= 0:
        raise _Fault("archive_space")
    return min(limit, _MAX_SEGMENT)


def _free(directory: int) -> int:
    """按服务账号实际可用块数计算余量，卷切为只读时拒绝继续写入。"""
    status = os.fstatvfs(directory)
    if status.f_flag & os.ST_RDONLY:
        raise _Fault("archive_mount")
    return status.f_bavail * status.f_frsize


class _SegmentFile(io.FileIO):
    """对复用器写出的实际字节设限，保留 Matroska 尾部索引回写能力。"""

    def __init__(self, fd: int, limit: int, config: ArchiveConfig) -> None:
        """接管独占创建的临时文件并保存本段预算。"""
        super().__init__(fd, "r+b")
        self.limit = limit
        self.config = config
        self.checked = time.monotonic()

    def write(self, data: Buffer, /) -> int:
        """逐次写入前复核空闲底线和文件上限，拒绝短写。"""
        size = memoryview(data).nbytes
        now = time.monotonic()
        if now - self.checked >= 1:
            _validate_volume(self.config, self.fileno())
            self.checked = now
        if (self.tell() + size > self.limit
                or _free(self.fileno()) < self.config.reserve_bytes + size + _OVERHEAD):
            raise _Fault("archive_space")
        count = super().write(data)
        if count != size:
            raise _Fault("archive_io")
        return count


@contextmanager
def _segment(config: ArchiveConfig, name: str, stream: av.VideoStream
             ) -> Iterator[tuple[av.container.OutputContainer, av.VideoStream]]:
    """先预留全局配额，成功封装、同步和保存校验清单后原子发布单段视频。"""
    started = datetime.now(UTC)
    stem = f"{name}-{started:%Y%m%dT%H%M%S}-{uuid.uuid4().hex}"
    with _directory(config) as directory:
        fcntl.flock(directory, fcntl.LOCK_EX)
        limit = _space(directory, config)
        fd = os.open(stem + ".part", os.O_RDWR | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        with _SegmentFile(fd, limit, config) as file:
            fcntl.flock(directory, fcntl.LOCK_UN)
            with av.open(file, mode="w", format="matroska") as output:
                yield output, output.add_stream_from_template(stream)
            ended = datetime.now(UTC)
            os.fsync(fd)
            file.seek(0)
            receipt = {
                "name": name, "start_utc": started.isoformat(), "end_utc": ended.isoformat(),
                "sha256": hashlib.file_digest(file, "sha256").hexdigest(),
                "bytes": os.fstat(fd).st_size,
            }
        fcntl.flock(directory, fcntl.LOCK_EX)
        _validate_volume(config, directory)
        if _free(directory) < config.reserve_bytes + _OVERHEAD:
            raise _Fault("archive_space")
        manifest = os.open(stem + ".json", os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=directory)
        with os.fdopen(manifest, "w", encoding="utf-8") as target:
            json.dump(receipt, target)
            target.flush()
            os.fsync(manifest)
        os.rename(stem + ".part", stem + ".mkv", src_dir_fd=directory, dst_dir_fd=directory)
        os.fsync(directory)


def _copy(config: ArchiveConfig, name: str, source: av.container.InputContainer,
          on_status: Callable[[str], None], stopping: Callable[[], bool]) -> None:
    """只取第一路视频包，按关键帧切段、重置每段时间原点，不解码或重编码。"""
    if len(source.streams.video) != 1 or source.streams.video[0].codec_context.name not in ("h264", "hevc"):
        raise _Fault("archive_media")
    stream = source.streams.video[0]
    origin: int | None = None
    output: av.container.OutputContainer | None = None
    track: av.VideoStream | None = None
    last_heartbeat = time.monotonic()
    with ExitStack() as segment:
        for packet in source.demux(stream):
            if stopping():
                break
            if not packet.size:
                continue
            if origin is None and (not packet.is_keyframe or packet.is_corrupt or packet.pts is None):
                continue
            if packet.pts is None or packet.time_base is None or packet.is_corrupt:
                raise _Fault("archive_media")
            if packet.is_keyframe and (origin is None or (packet.pts - origin) * packet.time_base >= _SEGMENT_SECONDS):
                if origin is not None:
                    segment.close()
                    on_status("finalized")
                origin = packet.pts
                output, track = segment.enter_context(_segment(config, name, stream))
                on_status("recording")
            if origin is None or track is None or output is None:
                raise _Fault("archive_media")
            packet.pts -= origin
            if packet.dts is not None:
                packet.dts -= origin
            packet.stream = track
            output.mux(packet)
            if time.monotonic() - last_heartbeat >= 1:
                on_status("recording")
                last_heartbeat = time.monotonic()
    if origin is not None:
        on_status("finalized")


def record(config: ArchiveConfig, name: str, url: str, on_status: Callable[[str], None],
           stopping: Callable[[], bool]) -> None:
    """归档子进程只订阅受控本机网关，向监督进程报告状态和不含地址的错误。"""
    # 仅在独立工作进程关闭可能带有完整授权地址的 libav 日志。
    av.logging.set_level(None)
    av.logging.set_libav_level(-8)
    try:
        parsed = urlsplit(url)
        if (not name or Path(name).name != name or name == ".." or parsed.scheme != "rtsp"
                or parsed.hostname not in ("127.0.0.1", "::1")):
            raise _Fault("archive_media")
        on_status("waiting_keyframe")
        with av.open(url, format="rtsp", timeout=(8.0, 5.0),
                     options={"rtsp_transport": "tcp", "allowed_media_types": "video"}) as source:
            _copy(config, name, source, on_status, stopping)
        if not stopping():
            raise _Fault("archive_media")
    except _Fault:
        raise
    except (av.FFmpegError, ValueError):
        raise _Fault("archive_media") from None
    except OSError:
        raise _Fault("archive_io") from None


def _local_file(path: Path) -> io.FileIO:
    """只在本地打开普通文件供校验，拒绝软链接、管道及设备。"""
    fd = os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    file = io.FileIO(fd, "rb")
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        file.close()
        raise _Fault("archive_verify")
    return file


def verify(path: Path) -> dict[str, object]:
    """校验清单和原始分片的 SHA-256，完整解码单视频轨，返回可回放帧数和时段。"""
    try:
        if path.suffix != ".mkv":
            raise _Fault("archive_verify")
        with _local_file(path.with_suffix(".json")) as manifest:
            receipt = json.loads(manifest.read(_OVERHEAD))
        with _local_file(path) as file:
            if (not isinstance(receipt, dict) or receipt.get("bytes") != os.fstat(file.fileno()).st_size
                    or hashlib.file_digest(file, "sha256").hexdigest() != receipt.get("sha256")):
                raise _Fault("archive_verify")
            file.seek(0)
            with av.open(file, mode="r", format="matroska") as clip:
                if len(clip.streams) != 1 or not clip.streams.video:
                    raise _Fault("archive_verify")
                frames = 0
                for frame in clip.decode(video=0):
                    if frame.is_corrupt or frame.decode_error_flags or (not frames and not frame.key_frame):
                        raise _Fault("archive_verify")
                    frames += 1
                if not frames:
                    raise _Fault("archive_verify")
        return {
            "frames": frames,
            "start_utc": datetime.fromisoformat(receipt["start_utc"]).isoformat(),
            "end_utc": datetime.fromisoformat(receipt["end_utc"]).isoformat(),
        }
    except (KeyError, OSError, TypeError, av.FFmpegError, ValueError):
        raise _Fault("archive_verify") from None
