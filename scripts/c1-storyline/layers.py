"""C1 已授权生成内容的时间线约束。声音交给 FireRed 原生轨道，透明装饰使用 MoviePy 图层。"""

from __future__ import annotations

from pathlib import Path
import subprocess
import av
from typing import Any, Literal

import numpy as np
from moviepy import ImageClip
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field

Data = dict[str, Any]


class Voice(BaseModel):
    """按生成素材 ID 将语音放到时间线上，默认保留整句。"""

    model_config = ConfigDict(extra="forbid")
    assetId: str = Field(min_length=1, max_length=180, description="已生成 voice 素材的 id")
    startMs: int = Field(default=0, ge=0, description="在作品内开始播放配音的毫秒数")
    offsetMs: int = Field(default=0, ge=0, description="从配音中跳过的毫秒数")
    endMs: int | None = Field(default=None, gt=0, description="在作品内结束的毫秒数，可指定提前截断")


class AudioEffect(Voice):
    """独立处理的局部音效，可调整取样位置、响度及两端淡化。"""

    assetId: str = Field(min_length=1, max_length=180, description="已授权 effect 素材的 id")
    gainPercent: int = Field(default=100, ge=1, le=200)
    fadeInMs: int = Field(default=0, ge=0, le=10_000)
    fadeOutMs: int = Field(default=0, ge=0, le=10_000)


class Decoration(BaseModel):
    """放在画面和字幕之间的透明装饰，宽度按画布较短边的比例计算。"""

    model_config = ConfigDict(extra="forbid")
    assetId: str = Field(min_length=1, max_length=180, description="已生成 decoration 素材的 id")
    startMs: int = Field(default=0, ge=0)
    endMs: int | None = Field(default=None, gt=0, description="在作品内结束的毫秒数，默认到片尾")
    position: Literal["top_left", "top_right", "bottom_left", "bottom_right", "center"] = "top_right"
    widthPercent: int = Field(default=25, ge=5, le=100)
    xPercent: int | None = Field(default=None, ge=0, le=100, description="覆盖水平预设，左侧 0、右侧 100，图层保持在画面内")
    yPercent: int | None = Field(default=None, ge=0, le=100, description="覆盖垂直预设，顶部 0、底部 100")
    opacityPercent: int | None = Field(default=None, ge=1, le=100, description="在原透明度上保留的百分比，默认不变")


def layer_assets(job: Data) -> Data:
    """逐个校验服务端交付的生成素材，绝对路径只供渲染使用。"""
    assets: Data = {}
    # 经营者已授权的 Logo 使用已有装饰轨，复用原图落位，禁止将本店标识当成生成素材。
    for item in job.get("assets") or []:
        if item.get("logo"):
            assets[item["id"]] = {**item, "kind": "decoration"}
    for music in job.get("music") or []:
        assets[music["id"]] = {**music, "kind": "music"}
    for item in job.get("generated") or []:
        source = Path(item["path"])
        if not source.is_absolute() or source.is_symlink() or not source.is_file() or item["id"] in assets:
            raise ValueError("新增素材不可用")
        assets[item["id"]] = item
    return assets


def edit_layers(tracks: Data, voices: list[Voice] | None, decorations: list[Decoration] | None,
                assets: Data, length: int, effects: list[AudioEffect] | None = None) -> None:
    """把模型指定的位置归一为原生毫秒轨道。未指定的轨道原样保留，禁止无意截断配音。"""
    for track, kind, items in (("voiceover", "voice", voices), ("audioEffects", "effect", effects)):
        if items is None:
            continue
        tracks[track] = []
        for item in items:
            source = assets.get(item.assetId, {})
            if source.get("kind") != kind:
                raise ValueError(f"此轨道只能引用本次已授权的 {kind} 素材 id")
            available = source["durationMs"] - item.offsetMs
            end = item.endMs or (item.startMs + available)
            duration = end - item.startMs
            if not 0 < duration <= available:
                raise ValueError("所选音频区间超出声音长度")
            layer = {
                "assetId": item.assetId,
                "timeline_window": {"start": item.startMs, "end": end},
                "source_window": {"start": item.offsetMs, "end": item.offsetMs + duration},
            }
            if isinstance(item, AudioEffect):
                layer.update(gainPercent=item.gainPercent, fadeInMs=item.fadeInMs, fadeOutMs=item.fadeOutMs)
            tracks[track].append(layer)
    if decorations is not None:
        tracks["decorations"] = [{
            **item.model_dump(exclude={"startMs", "endMs"}, exclude_none=True),
            "timeline_window": {"start": item.startMs, "end": item.endMs or length},
        } for item in decorations]
    validate_layers(tracks, assets, length)


def validate_layers(tracks: Data, assets: Data, length: int) -> None:
    """所有新旧层必须匹配已授权素材和成片范围，不能沿用快照中的文件位置。"""
    if len(tracks.get("audioEffects", [])) > 32:
        raise ValueError("单版最多 32 段音效，请先精简音轨")
    for key, kind in (("voiceover", "voice"), ("decorations", "decoration"), ("audioEffects", "effect")):
        for item in tracks.get(key, []):
            source = assets.get(item["assetId"], {})
            if source.get("kind") != kind:
                raise ValueError(f"{kind} 只能引用本次已授权的同类生成素材 id")
            window = item["timeline_window"]
            if kind == "effect":
                start, end = item["source_window"]["start"], item["source_window"]["end"]
                if not 0 <= start < end <= source["durationMs"] or end-start != window["end"]-window["start"]:
                    raise ValueError("音效取样与原素材不匹配")
            if not 0 <= window["start"] < window["end"] <= length:
                raise ValueError(f"{kind} 结束于 {window['end']} ms，成片时长 {length} ms，请调整镜头或轨道时长")


def decoration_clip(item: Data, canvas: tuple[int, int]) -> ImageClip:
    """在画布内等比缩放保留透明通道的装饰，避免把图片当成全屏镜头。"""
    width, height = canvas
    side = max(1, round(min(canvas) * item["widthPercent"] / 100))
    with Image.open(item["path"]) as raw:
        image = raw.convert("RGBA")
        image.thumbnail((side, side), Image.Resampling.LANCZOS)
        layer = ImageClip(np.asarray(image))
    margin = int(min(canvas) * 0.04)
    horizontal, vertical = width - layer.w, height - layer.h
    position = item["position"]
    x = min(margin, horizontal // 2)
    y = min(margin, vertical // 2)
    if position == "center":
        x, y = horizontal // 2, vertical // 2
    else:
        if position.endswith("_right"):
            x = horizontal - x
        if position.startswith("bottom_"):
            y = vertical - y
    if "xPercent" in item:
        x = round(horizontal * item["xPercent"] / 100)
    if "yPercent" in item:
        y = round(vertical * item["yPercent"] / 100)
    if "opacityPercent" in item:
        layer = layer.with_opacity(item["opacityPercent"] / 100)
    window = item["timeline_window"]
    return layer.with_start(window["start"] / 1000).with_end(window["end"] / 1000).with_position((x, y))


def mix_effects(video: Path, tracks: Data, assets: Data) -> None:
    """混入独立音效。只使用已验证时间线和授权文件，复制原视频流，支持原片没有音轨的情况。"""
    effects = tracks.get("audioEffects")
    if not effects:
        return
    with av.open(str(video)) as media:
        has_audio = bool(media.streams.audio)
        stream = media.streams.video[0]
        if not stream.time_base or not stream.duration:
            raise ValueError("视频播放时长不可用")
        duration = float(stream.duration * stream.time_base)
    args = ["ffmpeg", "-nostdin", "-n", "-v", "error", "-protocol_whitelist", "file", "-i", str(video)]
    if has_audio:
        filters = [f"[0:a:0]aresample=48000,apad,atrim=duration={duration:.6f}[base]"]
    else:
        filters = [f"anullsrc=r=48000:cl=stereo:d={duration:.6f}[base]"]
    channels = ["[base]"]
    for index, item in enumerate(effects, 1):
        path = Path(assets[item["assetId"]]["path"])
        if not path.is_absolute() or path.is_symlink() or path.suffix != ".wav" or not path.is_file():
            raise ValueError("授权音效不可用")
        args.extend(["-protocol_whitelist", "file", "-f", "wav", "-i", str(path)])
        window = item["timeline_window"]
        length = window["end"] - window["start"]
        offset = item["source_window"]["start"]
        fade_in, fade_out = min(item["fadeInMs"], length), min(item["fadeOutMs"], length)
        chain = [f"[{index}:a:0]atrim=start={offset / 1000}:duration={length / 1000}",
                 "asetpts=PTS-STARTPTS", "aresample=48000", f'volume={item["gainPercent"] / 100}']
        if fade_in:
            chain.append(f"afade=in:d={fade_in / 1000}")
        if fade_out:
            chain.append(f"afade=out:st={(length-fade_out) / 1000}:d={fade_out / 1000}")
        channel = f"[a{index}]"
        chain.append(f'adelay={window["start"]}:all=1{channel}')
        filters.append(",".join(chain))
        channels.append(channel)
    filters.append("".join(channels) + f"amix=inputs={len(channels)}:normalize=0:duration=first,"
                   "alimiter=limit=0.95:level=false:latency=true[out]")
    target = video.with_suffix(".fx.mp4")
    try:
        subprocess.run([*args, "-filter_complex_threads", "2", "-filter_complex", ";".join(filters),
                        "-map", "0:v:0", "-map", "[out]", "-c:v", "copy", "-c:a", "aac", "-b:a", "160k",
                        "-movflags", "+faststart", str(target)], check=True, timeout=120,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        target.replace(video)
    finally:
        target.unlink(missing_ok=True)
