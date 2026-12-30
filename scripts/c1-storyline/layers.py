"""C1 已授权生成内容的时间线约束。声音交给 FireRed 原生轨道，透明装饰使用 MoviePy 图层。"""

from __future__ import annotations

from pathlib import Path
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


class Decoration(BaseModel):
    """放在画面和字幕之间的透明装饰，宽度按画布较短边的比例计算。"""

    model_config = ConfigDict(extra="forbid")
    assetId: str = Field(min_length=1, max_length=180, description="已生成 decoration 素材的 id")
    startMs: int = Field(default=0, ge=0)
    endMs: int | None = Field(default=None, gt=0, description="在作品内结束的毫秒数，默认到片尾")
    position: Literal["top_left", "top_right", "bottom_left", "bottom_right", "center"] = "top_right"
    widthPercent: int = Field(default=25, ge=5, le=100)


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
                assets: Data, length: int) -> None:
    """把模型指定的位置归一为原生毫秒轨道。未指定的轨道原样保留，禁止无意截断配音。"""
    if voices is not None:
        tracks["voiceover"] = []
        for voice in voices:
            source = assets.get(voice.assetId, {})
            if source.get("kind") != "voice":
                raise ValueError("配音只能引用本次已授权的 voice 素材 id")
            available = source["durationMs"] - voice.offsetMs
            end = voice.endMs or (voice.startMs + available)
            duration = end - voice.startMs
            if not 0 < duration <= available:
                raise ValueError("所选配音区间超出已生成的声音长度")
            tracks["voiceover"].append({
                "assetId": voice.assetId,
                "timeline_window": {"start": voice.startMs, "end": end},
                "source_window": {"start": voice.offsetMs, "end": voice.offsetMs + duration},
            })
    if decorations is not None:
        tracks["decorations"] = [{
            "assetId": item.assetId, "position": item.position, "widthPercent": item.widthPercent,
            "timeline_window": {"start": item.startMs, "end": item.endMs or length},
        } for item in decorations]
    validate_layers(tracks, assets, length)


def validate_layers(tracks: Data, assets: Data, length: int) -> None:
    """所有新旧层必须匹配已授权素材和成片范围，不能沿用快照中的文件位置。"""
    for key, kind in (("voiceover", "voice"), ("decorations", "decoration")):
        for item in tracks.get(key, []):
            source = assets.get(item["assetId"], {})
            if source.get("kind") != kind:
                raise ValueError(f"{kind} 只能引用本次已授权的同类生成素材 id")
            window = item["timeline_window"]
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
    window = item["timeline_window"]
    return layer.with_start(window["start"] / 1000).with_end(window["end"] / 1000).with_position((x, y))
