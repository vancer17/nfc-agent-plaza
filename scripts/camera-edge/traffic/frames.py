"""订阅 P0 与封闭离线回放。归一化为同一代次的源时间和独立的 UTC 锚点，不拼接文件时间戳。"""

import json
from collections.abc import Iterator
from dataclasses import dataclass, field, replace
from datetime import datetime
from fractions import Fraction
from hashlib import file_digest
from heapq import merge
from math import isfinite
from pathlib import Path

from camera_edge import HEIGHT, WIDTH, native_length, read_private, slug

from .config import Channel, Plan, integer
from .inference import Box, sample_size

__all__ = ["HEIGHT", "WIDTH", "Sample", "replay", "subscribed", "synthetic"]


@dataclass(frozen=True, slots=True)
class Sample:
    """已验证输入。PTS 表示源时间，UTC 是交付时间，不能据其抖动推断源时间倒退。"""

    channel: str
    epoch: str
    seq: int
    pts: Fraction
    utc: float  # 实时为 P0 完成收帧的 UTC；无交付记录的离线输入使用清单锚点。
    received: int = 0
    degraded: bool = False
    pixels: bytes = field(default=b"", repr=False)
    boxes: tuple[Box, ...] | None = field(default=None, repr=False)
    detail: bool = False  # 兼容已部署核查订阅的细节画幅，正式分析固定请求原画幅。
    native: bool = False  # 源画幅 BGR24，由模型按原片比例预处理。
    delivery_mono_ns: int | None = None  # P1 交付单调时钟，约束源时间异常加速；回放保留原值，不用于本机帧龄。

    @property
    def cursor(self) -> str:
        """与 P0 的单代游标保持一致，重启后能直接继续订阅。"""
        return f"{self.epoch}.{self.seq}"


def subscribed(c: Channel, meta: dict[str, object], pixels: bytes, now_ns: int, *,
               detail: bool = False, native: bool = False) -> Sample:
    """校验来源、标定、时钟及请求画幅，禁止用上一规格的低清快照充当细节帧。

    :param c: 计划中的机位。
    :param meta: P0 的抽帧元数据。
    :param pixels: 本次紧凑 BGR24 帧。
    :param now_ns: 当前单调时间。
    :param detail: 已有旁路是否请求细节采样。
    :param native: 是否请求原画幅分析采样。
    :returns: 源时钟有效的单帧样本。
    """
    width, height = sample_size(c, detail=detail, native=native)
    epoch, base, wall = meta.get("epoch"), meta.get("time_base"), meta.get("observed_utc")
    seq = integer(meta.get("seq"), 1, 2**63 - 1)
    if (meta.get("ok") is not True or meta.get("source_id") != c.source or meta.get("channel_id") != c.key
            or not isinstance(epoch, str) or not epoch.isalnum() or len(epoch) > 64
            or meta.get("cursor") != f"{epoch}.{seq}" or not isinstance(base, list) or len(base) != 2
            or not isinstance(wall, str) or (meta.get("source_width"), meta.get("source_height")) != c.size
            or (meta.get("width"), meta.get("height"), meta.get("pixel_format")) != (width, height, "bgr24")
            or meta.get("length") != len(pixels) or len(pixels) != width * height * 3):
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
    return Sample(c.key, epoch, seq, pts * scale, at.timestamp(), received, rate < c.fps, pixels,
                  detail=detail, native=native, delivery_mono_ns=now_ns)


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
    """复用实时原画幅规格，按源 PTS 抽帧，不对缺帧补图。

    :param channel: 清单中已授权的机位。
    :param root: 本次只读回放清单所在目录。
    :param clip: 绑定来源、文件摘要与首帧 UTC 的视频描述。
    :yields: 按登记帧率选出的原尺寸 BGR24 样本。
    :raises ValueError: 录像、采集身份或时钟校验失败。
    """
    import av

    native_length(*channel.size)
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
                image = frame.reformat(format="bgr24", interpolation="BILINEAR", threads=1)
                seq += 1
                yield Sample(channel.key, epoch, seq, pts, anchor + float(pts - origin),
                             pixels=image.to_ndarray().tobytes(), native=True)


def _timed(streams: dict[str, Iterator[Sample]], manifest: Path, timing: Path) -> Iterator[Sample]:
    """用逐帧交付记录驱动录像读取，不把现场抖动重新排成理想源时序。

    :param streams: 每路已校验录像的采样迭代器。
    :param manifest: 时序记录必须绑定的同一录像清单。
    :param timing: 按实际交付单调时间排序的私有 JSONL。
    :yields: 保留 P0 序号、交付 UTC 和 P1 交付单调时间的源图。
    :raises ValueError: 错源、错帧、退序、缺行或多行。
    """
    with manifest.open("rb") as source:
        manifest_hash = file_digest(source, "sha256").hexdigest()
    if timing.is_symlink():
        raise ValueError("交付时序不能通过链接替换来源")
    previous = 0
    sequences: dict[str, int] = {}
    with timing.open("rb") as source:
        header = json.loads(source.readline(65537))
        if header != {"schema": "tracking-timing-v1", "manifest_sha256": manifest_hash}:
            raise ValueError("交付时序未绑定本次录像清单")
        while line := source.readline(65537):
            if len(line) > 65536:
                raise ValueError("交付时序记录过长")
            row = json.loads(line)
            if not isinstance(row, dict) or row.keys() != {"channel", "epoch", "seq", "pts", "utc", "delivery_mono_ns"}:
                raise ValueError("交付时序字段无效")
            key = slug(row["channel"])
            stream = streams.get(key)
            sample = next(stream, None) if stream is not None else None
            pts = row["pts"]
            if (sample is None or row["epoch"] != sample.epoch or not isinstance(pts, dict)
                    or pts != {"num": str(sample.pts.numerator), "den": sample.pts.denominator}
                    or type(pts["den"]) is not int):
                raise ValueError("交付时序没有对应的源帧")
            seq = integer(row["seq"], sequences.get(key, 0) + 1, 2**63 - 1)
            mono, utc = row["delivery_mono_ns"], row["utc"]
            if (not isinstance(mono, str) or not 1 <= len(mono) <= 19
                    or not mono.isascii() or not mono.isdecimal()
                    or type(utc) not in (int, float) or not isfinite(utc)):
                raise ValueError("交付时钟无效")
            stamp = integer(int(mono), previous + 1, 2**63 - 1)
            if str(stamp) != mono:
                raise ValueError("交付单调时间格式无效")
            previous, sequences[key] = stamp, seq
            yield replace(sample, seq=seq, utc=float(utc), delivery_mono_ns=stamp)
    if any(next(stream, None) is not None for stream in streams.values()):
        raise ValueError("交付时序缺少源帧，不允许跳过空帧或缺测")


def replay(plan: Plan, manifest: Path, *, timing: Path | None = None) -> Iterator[Sample]:
    """有交付记录时按现场顺序回放，否则按清单 UTC 锚点归并原画幅。

    :param plan: 当前离线计划。
    :param manifest: 视频与 UTC 锚点清单。
    :param timing: 可选的逐帧真实交付时序；不参与本机实时期限判断。
    :yields: 顺序合并后的样本。
    """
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
    frames = _timed(streams, manifest, timing) if timing is not None else merge(*streams.values(), key=lambda item: item.utc)
    for frame in frames:
        if not plan.active(frame.utc):
            raise ValueError("回放超出登记窗口")
        yield frame
