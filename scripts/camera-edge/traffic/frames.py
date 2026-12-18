"""订阅 P0 与封闭离线回放。归一化为同一代次的源时间和独立的 UTC 锚点，不拼接文件时间戳。"""

import json
from collections.abc import Iterator
from dataclasses import dataclass, field
from datetime import datetime
from fractions import Fraction
from hashlib import file_digest
from heapq import merge
from math import isfinite
from pathlib import Path

from camera_edge.config import read_private, slug
from camera_edge.decoder import HEIGHT, WIDTH

from .config import Channel, Plan, integer
from .inference import Box


@dataclass(frozen=True, slots=True)
class Sample:
    """已验证输入。实时帧使用单调时钟测帧龄，离线检测框和视频使用独立 UTC 对齐。"""

    channel: str
    epoch: str
    seq: int
    pts: Fraction
    utc: float
    received: int = 0
    degraded: bool = False
    pixels: bytes = field(default=b"", repr=False)
    boxes: tuple[Box, ...] | None = field(default=None, repr=False)

    @property
    def cursor(self) -> str:
        """与 P0 的单代游标保持一致，重启后能直接继续订阅。"""
        return f"{self.epoch}.{self.seq}"


def subscribed(c: Channel, meta: dict[str, object], pixels: bytes, now_ns: int) -> Sample:
    """校验最新帧来源、标定画幅、序号、实际采样率、时间基和紧凑 BGR 布局。"""
    epoch, base, wall = meta.get("epoch"), meta.get("time_base"), meta.get("observed_utc")
    seq = integer(meta.get("seq"), 1, 2**63 - 1)
    if (meta.get("ok") is not True or meta.get("source_id") != c.source or meta.get("channel_id") != c.key
            or not isinstance(epoch, str) or not epoch.isalnum() or len(epoch) > 64
            or meta.get("cursor") != f"{epoch}.{seq}" or not isinstance(base, list) or len(base) != 2
            or not isinstance(wall, str) or (meta.get("source_width"), meta.get("source_height")) != c.size
            or (meta.get("width"), meta.get("height"), meta.get("pixel_format")) != (WIDTH, HEIGHT, "bgr24")
            or meta.get("length") != len(pixels) or len(pixels) != WIDTH * HEIGHT * 3):
        raise ValueError("订阅身份或画幅不匹配")
    integer(meta.get("configured_fps"), c.fps, c.fps)
    received = integer(meta.get("recv_mono_ns"), 1, now_ns)
    integer(meta.get("ready_mono_ns"), received, now_ns)
    rate = integer(meta.get("fps"), 1, c.fps)
    pts = integer(meta.get("pts"), -2**63, 2**63 - 1)
    scale = Fraction(integer(base[0], 1, 2**31), integer(base[1], 1, 2**31))
    at = datetime.fromisoformat(wall)
    if at.tzinfo is None:
        raise ValueError("帧交付时间缺失时区")
    return Sample(c.key, epoch, seq, pts * scale, at.timestamp(), received, rate < c.fps, pixels)


def _box(value: object) -> Box:
    """拒绝越界、退化和非数值的合成检测输入。"""
    if not isinstance(value, list) or len(value) != 5 or any(type(v) not in (float, int) for v in value):
        raise ValueError("需要像素框 xyxy 和置信度")
    a, b, c, d, score = map(float, value)
    if not (0 <= a < c <= WIDTH and 0 <= b < d <= HEIGHT and 0 <= score <= 1):
        raise ValueError("合成检测框范围错误")
    return a, b, c, d, score


def synthetic(plan: Plan, path: Path) -> Iterator[Sample]:
    """逐行消费预先排序的合成检测结果，空数组代表真实零检测，缺行代表缺帧。"""
    end = plan.scheduled_end()
    previous = -1.
    with path.open("rb") as stream:
        while line := stream.readline(65537):
            if len(line) > 65536:
                raise ValueError("回放记录过长")
            row = json.loads(line)
            if not isinstance(row, dict) or row.keys() != {"channel", "epoch", "seq", "ms", "boxes"}:
                raise ValueError("合成帧字段无效")
            key, epoch = slug(row["channel"]), slug(row["epoch"])
            elapsed = Fraction(integer(row["ms"], 0, (end - plan.start) * 1000 - 1), 1000)
            at = plan.start + float(elapsed)
            boxes = row["boxes"]
            if key not in plan.channels or at < previous or not isinstance(boxes, list) or len(boxes) > 200:
                raise ValueError("回放顺序、机位或框数量无效")
            previous = at
            yield Sample(key, epoch, integer(row["seq"], 1, 2**53), elapsed, at,
                         boxes=tuple(_box(v) for v in boxes))


def _movie(channel: Channel, root: Path, clip: dict[str, object]) -> Iterator[Sample]:
    """仅从清单同目录读取校验过的本地单视频。按源 PTS 抽帧，独立锚定首帧。"""
    import av

    name, anchor = clip.get("file"), clip.get("first_utc")
    if (clip.keys() != {"channel", "source_id", "file", "epoch", "sha256", "first_utc"}
            or clip["source_id"] != channel.source or not isinstance(name, str)
            or Path(name).name != name or not name.endswith(".mkv") or (root / name).is_symlink()
            or type(anchor) not in (float, int) or not isinstance(anchor, (float, int)) or not isfinite(anchor)):
        raise ValueError("回放清单、设备或锚点无效")
    epoch = slug(clip["epoch"])
    with (root / name).open("rb") as source:
        if file_digest(source, "sha256").hexdigest() != clip["sha256"]:
            raise ValueError("回放校验和不一致")
        source.seek(0)
        with av.open(source, mode="r", format="matroska", options={"protocol_whitelist": "file"}) as container:
            if len(container.streams.video) != 1:
                raise ValueError("每个文件只允许一个视频轨")
            video = container.streams.video[0]
            codec = video.codec_context
            if codec.name not in ("h264", "hevc") or (codec.width, codec.height) != channel.size:
                raise ValueError("回放编码或标定不匹配")
            video.codec_context.thread_count = 2
            origin = last = due = None
            seq = 0
            for frame in container.decode(video):
                if (frame.pts is None or frame.time_base is None or frame.is_corrupt or frame.decode_error_flags
                        or (frame.width, frame.height) != channel.size):
                    raise ValueError("回放帧不连续或画幅失效")
                pts = Fraction(frame.pts) * frame.time_base
                if last is not None and pts <= last:
                    raise ValueError("回放时间倒退")
                last = pts
                if origin is None or due is None:
                    origin = due = pts
                if pts < due:
                    continue
                step = Fraction(1, channel.fps)
                due += (1 + (pts - due) // step) * step
                image = frame.reformat(width=WIDTH, height=HEIGHT, format="bgr24", interpolation="BILINEAR", threads=1)
                seq += 1
                yield Sample(channel.key, epoch, seq, pts, anchor + float(pts - origin),
                             pixels=image.to_ndarray().tobytes())


def replay(plan: Plan, manifest: Path) -> Iterator[Sample]:
    """各路按独立校时后首帧时间归并，每次每路至多一个文件，分段需单独回放。"""
    plan.scheduled_end()
    doc = read_private(manifest)
    clips = doc.get("clips")
    if doc.keys() != {"clips"} or not isinstance(clips, list) or not 1 <= len(clips) <= len(plan.channels):
        raise ValueError("回放清单无效")
    streams: dict[str, Iterator[Sample]] = {}
    for clip in clips:
        if not isinstance(clip, dict):
            raise TypeError("回放项无效")
        key = slug(clip.get("channel"))
        if key not in plan.channels or key in streams:
            raise ValueError("回放通道无效")
        streams[key] = _movie(plan.channels[key], manifest.parent, clip)
    for frame in merge(*streams.values(), key=lambda item: item.utc):
        if not plan.active(frame.utc):
            raise ValueError("回放超出登记窗口")
        yield frame
