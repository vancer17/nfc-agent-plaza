"""C1 单镜头构图、调色及单句字幕。保留原片和可重用参数，在渲染阶段按最终画幅合成。"""

from __future__ import annotations

from fractions import Fraction
from pathlib import Path
from typing import Any, Literal

import av
from moviepy import ImageClip, VideoFileClip
import numpy as np
from open_storyline.nodes.core_nodes.render_video import (
    MediaCache, PillowSubtitleRenderer, SUBTITLE_MAX_WIDTH_RATIO, SUBTITLE_PADDING_X, SUBTITLE_PADDING_Y,
)
from PIL import Image, ImageColor, ImageDraw, ImageOps
from pydantic import BaseModel, ConfigDict, Field

Data = dict[str, Any]


class Look(BaseModel):
    """镜头级设置，省略项沿用当前值。构图焦点取百分比，调色为正增强、负减弱、零还原。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    fit: Literal["cover", "contain"] | None = Field(default=None, description="铺满裁切 cover 或完整适配 contain，默认随画幅设置")
    focusX: int | None = Field(default=None, ge=0, le=100, description="保留左侧 0、居中 50、右侧 100")
    focusY: int | None = Field(default=None, ge=0, le=100, description="保留顶部 0、居中 50、底部 100")
    zoomPercent: int | None = Field(default=None, ge=100, le=300, description="在适配基础上放大，100 原大小")
    brightness: int | None = Field(default=None, ge=-100, le=100)
    contrast: int | None = Field(default=None, ge=-100, le=100)
    saturation: int | None = Field(default=None, ge=-100, le=100)
    warmth: int | None = Field(default=None, ge=-100, le=100, description="正值偏暖，负值偏冷")


class Appearance(BaseModel):
    """单句字幕排版。局部参数优先，省略时使用全局样式。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    position: Literal["top", "center", "bottom"] | None = None
    size: int | None = Field(default=None, ge=20, le=120, description="与全局字号相同，按最终画幅缩放")
    color: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$")
    highlight: str | None = Field(default=None, max_length=80, description="本句中要强调的连续原文，取首次出现，空串撤销")
    highlightColor: str | None = Field(default=None, pattern=r"^#[0-9a-fA-F]{6}$", description="强调色，默认金黄")


def apply_style(item: Data, key: str, patch: Look | Appearance | None, reset: bool = False) -> None:
    """只合并指定项。修正错字后，过期强调不会误落到其他字上。"""
    values = patch.model_dump(exclude_none=True) if patch else {}
    current = {} if reset else item.get(key, {})
    updated = {**current, **values}
    if key == "appearance":
        if values.get("highlight") and values["highlight"] not in item["text"].strip():
            raise ValueError("强调文字必须出现在当前字幕中")
        if not updated.get("highlight") or updated["highlight"] not in item["text"].strip():
            updated.pop("highlight", None)
            updated.pop("highlightColor", None)
    if updated:
        item[key] = updated
    else:
        item.pop(key, None)


def visual_labels(tracks: Data) -> list[Data]:
    """仅向界面投影实际挂载的样式，避免把构图、调色重复写入动画轨。"""
    labels = []
    for rows, prefix in ((tracks["video"], "shot"), (tracks["subtitles"], "text")):
        for index, item in enumerate(rows, 1):
            window = item["timeline_window"]
            look = item.get("look", {})
            for kind, enabled in (
                ("framing", look.keys() & {"fit", "focusX", "focusY", "zoomPercent"}),
                ("tone", any(look.get(name) for name in ("brightness", "contrast", "saturation", "warmth"))),
                ("caption_style", item.get("appearance")),
            ):
                if enabled:
                    labels.append({"kind": kind, "targetId": f"{prefix}-{index}",
                                   "durationMs": window["end"] - window["start"]})
    return labels


def filters(frame: av.VideoFrame, canvas: tuple[int, int], look: Data, background: tuple[int, ...]) -> av.filter.Graph:
    """用 PyAV 调用 FFmpeg。先从原片裁出所需区域再缩放，调色后补边，无模型自定义滤镜表达式。"""
    w, h = canvas
    sw, sh = frame.width, frame.height
    fit = max if look["fit"] == "cover" else min
    scale = fit(w / sw, h / sh) * look.get("zoomPercent", 100) / 100
    cw, ch = min(sw, max(1, round(w / scale))), min(sh, max(1, round(h / scale)))
    x = round((sw - cw) * look.get("focusX", 50) / 100)
    y = round((sh - ch) * look.get("focusY", 50) / 100)
    tw, th = min(w, max(1, round(sw * scale))), min(h, max(1, round(sh * scale)))

    graph = av.filter.Graph()
    chain = [graph.add_buffer(template=frame)]
    if (cw, ch) != (sw, sh):
        chain.append(graph.add("crop", f"{cw}:{ch}:{x}:{y}"))
    if (cw, ch) != (tw, th):
        chain.append(graph.add("scale", f"{tw}:{th}:flags=bicubic:threads=1"))
    k = 1 + look.get("contrast", 0) / 100
    bias = 128 * (1 - k) + look.get("brightness", 0) * 1.3
    warm = look.get("warmth", 0) * 0.6
    if bias or warm or k != 1:
        chain.append(graph.add("lutrgb", f"r=val*{k}+({bias + warm}):g=val*{k}+({bias}):b=val*{k}+({bias - warm})"))
    if look.get("saturation"):
        chain.append(graph.add("huesaturation", f"saturation={look['saturation'] / 100}"))
    if (w, h) != (tw, th):
        color = bytes(background).hex()
        chain.append(graph.add("pad", f"{w}:{h}:{(w - tw) // 2}:{(h - th) // 2}:color=0x{color}"))
    graph.link_nodes(*chain, graph.add("format", "pix_fmts=rgb24"), graph.add("buffersink"))
    graph.configure()
    return graph


class StyledMedia:
    """仅在原生拼接前替换指定镜头的取帧，复用 FireRed 切点、变速、音频及资源生命周期。"""

    def __init__(self, cache: MediaCache, canvas: tuple[int, int]) -> None:
        """同一原片的不同取景共用解码器，整次渲染只保留当前帧用到的滤镜组。"""
        self.cache = cache
        self.canvas = canvas
        self._bg_color = cache._bg_color
        self.default_fit = "cover" if cache._clip_compose_mode == "crop" else "contain"
        self.styles: dict[str, tuple[str, Data]] = {}
        self.raw: dict[str, VideoFileClip] = {}
        self.key = None

    def bind(self, items: list[Data]) -> list[Data]:
        """原生拼接按 source_path 查缓存。只给有调整的镜头创建内部键，不写入快照。"""
        result = []
        for index, item in enumerate(items):
            if item.get("look"):
                path = item["source_path"]
                key = f"shot-{index}{Path(path).suffix}"
                look = Look.model_validate(item["look"]).model_dump(exclude_none=True)
                self.styles[key] = (path, {"fit": self.default_fit, **look})
                item = {**item, "source_path": key}
            result.append(item)
        return result

    def apply(self, pixels: np.ndarray, look: Data) -> np.ndarray:
        """滤镜全部是单帧变换，音频与成片时间仍由原有时间线处理。"""
        frame = av.VideoFrame.from_ndarray(pixels, format="rgb24")
        frame.time_base = Fraction(1, 25)
        key = (frame.width, frame.height, look)
        if key != self.key:
            self.graph = filters(frame, self.canvas, look, self._bg_color)
            self.key = key
            self.counter = 0
        frame.pts = self.counter
        self.counter += 1
        self.graph.push(frame)
        return self.graph.pull().to_ndarray(format="rgb24")

    def get_image(self, key: str) -> np.ndarray:
        """原片静帧只做一次变换，按上游约定纠正方向和合成透明像素。"""
        if key not in self.styles:
            return self.cache.get_image(key)
        path, look = self.styles[key]
        with Image.open(path) as image:
            rgba = ImageOps.exif_transpose(image).convert("RGBA")
            rgb = Image.alpha_composite(Image.new("RGBA", rgba.size, "black"), rgba).convert("RGB")
            return self.apply(np.asarray(rgb), look)

    def get_video(self, key: str) -> VideoFileClip:
        """从授权原视频取样，避免对先前输出反复压缩或在已裁掉的画面上继续取景。"""
        if key not in self.styles:
            return self.cache.get_video(key)
        path, look = self.styles[key]
        if path not in self.raw:
            self.raw[path] = VideoFileClip(path, audio=self.cache._include_video_audio)

        def transform(frame: np.ndarray) -> np.ndarray:
            """只处理本镜头的可见图像。"""
            return self.apply(frame, look)

        return self.raw[path].image_transform(transform)


class StyledTitles(PillowSubtitleRenderer):
    """保留原生字体、描边、自动换行和透明蒙版，在同一排版上强调关键词。"""

    def titles(self, item: Data, canvas: tuple[int, int], style: Data) -> list[ImageClip]:
        """按单句覆盖全局样式，位置在文字动画开始前确定。"""
        self.local = Appearance.model_validate(item.get("appearance", {})).model_dump(exclude_none=True)
        options = dict(style)
        if "size" in self.local:
            options["font_size"] = self.local["size"]
        if "color" in self.local:
            options["font_color"] = (*ImageColor.getrgb(self.local["color"]), 255)
        titles = self.render([item], video_size=canvas, **options)
        if "position" in self.local:
            h = canvas[1]
            for index, title in enumerate(titles):
                y = {"top": h * 0.08, "center": (h - title.h) / 2, "bottom": h * 0.92 - title.h}
                titles[index] = title.with_position(("center", max(0, int(y[self.local["position"]]))))
        return titles

    def _make_clip(self, **kwargs: Any) -> ImageClip | None:
        """复用原生换行和绘制结果，只把强调范围的字形替换为第二种颜色。"""
        title = super()._make_clip(**kwargs)
        word = self.local.get("highlight")
        if not title or not word:
            return title
        color = ImageColor.getrgb(self.local.get("highlightColor", "#FFD147"))
        accent = super()._make_clip(**{**kwargs, "font_color": (*color, 255)})
        font = self._load_font(kwargs["font_size"])
        width = max(1, int(kwargs["video_size"][0] * SUBTITLE_MAX_WIDTH_RATIO))
        wrapped = self._wrap_text_by_width(kwargs["text"], font, width)
        lines = wrapped.split("\n")
        start = "".join(lines).find(word.replace("\n", ""))
        if start < 0:
            return title
        end = start + len(word.replace("\n", ""))
        draw = ImageDraw.Draw(Image.new("RGB", (1, 1)))
        stroke = kwargs["stroke_width"]
        bbox = draw.multiline_textbbox((0, 0), wrapped, font=font, align="center", stroke_width=stroke)
        longest = max(draw.textlength(line, font=font) for line in lines)
        step = draw.textbbox((0, 0), "A", font=font, stroke_width=stroke)[3] + stroke + 4
        pixels = title.get_frame(0).copy()
        emphasis = accent.get_frame(0)
        for i, line in enumerate(lines):
            if start < len(line) and end > 0:
                offset = SUBTITLE_PADDING_X - bbox[0] + (longest - draw.textlength(line, font=font)) / 2
                x0 = round(offset + draw.textlength(line[:max(0, start)], font=font))
                x1 = round(offset + draw.textlength(line[:end], font=font))
                y = SUBTITLE_PADDING_Y - bbox[1] + i * step
                bounds = draw.textbbox((0, y), line, font=font, stroke_width=stroke)
                region = np.s_[max(0, bounds[1]):bounds[3], max(0, x0):x1]
                pixels[region] = emphasis[region]
            start, end = start - len(line), end - len(line)

        def highlighted(_: np.ndarray) -> np.ndarray:
            """沿用原有起止时间、位置与透明蒙版。"""
            return pixels

        return title.image_transform(highlighted)
