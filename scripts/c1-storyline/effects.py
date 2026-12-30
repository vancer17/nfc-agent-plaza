"""C1 的单时间线特效。复用 FireRed 的原片拼接、首尾渐变、字幕排版、混音和最终编码。"""

from __future__ import annotations

from bisect import bisect_right
from functools import lru_cache
from typing import Any, Callable, Literal

import numpy as np
from moviepy import CompositeVideoClip, ImageClip, VideoClip, vfx
from open_storyline.nodes.core_nodes.render_video import RenderVideoPipeline
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field
from layers import decoration_clip
from visuals import StyledMedia, StyledTitles

Data = dict[str, Any]


class Effect(BaseModel):
    """目标编号取自本次编辑后的时间线，从一开始。工具只允许指定预设及其时长。"""

    model_config = ConfigDict(extra="forbid")
    kind: Literal[
        "fade_in", "fade_out",  # 全片首尾渐变
        "dissolve", "wipe_left", "wipe_right",  # 镜头间叠化、向左或向右擦除
        "zoom_in", "zoom_out",  # 镜头内推近或拉远
        "text_fade", "text_rise",  # 字幕淡入淡出、上浮
    ]
    targetId: str = Field(pattern=r"^(shot|text)-[1-9][0-9]{0,2}$", description=(
        "shot-1 起的镜头编号，转场指进入的下一个镜头，首尾渐变指首末镜头。文字动效用 text-1 起的字幕编号"
    ))
    durationMs: int = Field(default=400, ge=1, le=600000, description="渐变、转场或文字进场时长，缩放自动贯穿镜头")


def edit_effects(patch: list[Effect] | None, prior: Data, tracks: Data) -> list[Data]:
    """新指定的效果校验目标，未指定时优先跟随原镜头或字幕续用，删除的片段不再挂载效果。"""
    effects = patch if patch is not None else [Effect.model_validate(item) for item in prior.get("effects", [])]
    result: dict[tuple[str, str], Data] = {}
    for effect in effects:
        kind = effect.kind
        prefix, ordinal = effect.targetId.split("-")
        index = int(ordinal) - 1
        text = kind.startswith("text_")
        track = "subtitles" if text else "video"
        items = tracks[track]
        boundary = kind in {"fade_in", "fade_out"}
        if patch is None:
            old = prior[track][index]
            if boundary:
                index = 0 if kind == "fade_in" else len(items) - 1
            elif index >= len(items) or items[index] != old:
                # 顺序调整时追踪原片区间。若仅原位改字、替换镜头则保留该位置挂载的效果。
                fields = ("text",) if text else ("source", "source_window")
                fallback = index if len(prior[track]) == len(items) else len(items)
                index = next((i for i, item in enumerate(items)
                              if all(item[key] == old[key] for key in fields)), fallback)
        group = kind if boundary else "text" if text else "zoom" if kind.startswith("zoom_") else "transition"
        if (text != (prefix == "text") or index >= len(items) or (group == "transition" and index == 0)
                or (kind == "fade_in" and index != 0) or (kind == "fade_out" and index != len(items) - 1)):
            if patch is None:
                continue
            raise ValueError(f"{kind} 无法应用在 {effect.targetId}，请检查编号和转场位置")
        window = items[index]["timeline_window"]
        length = int(window["end"] - window["start"])
        limit = length // 2 if text else length
        duration = length if group == "zoom" else min(effect.durationMs, max(1, limit))
        target = f"{prefix}-{index + 1}"
        if (target, group) in result and patch is not None:
            raise ValueError(f"{target} 已有同类效果")
        result[target, group] = {"kind": kind, "targetId": target, "durationMs": duration}
    return list(result.values())


def retarget(items: list[Data], shots: dict[int, list[int]], texts: dict[int, list[int]], tracks: Data) -> list[Data]:
    """首尾效果跟随成片，文字动效跟随原句，缩放覆盖保留的镜头，转场仅保留一次。"""
    updated: list[Effect] = []
    for item in items:
        effect = Effect.model_validate(item)
        prefix, ordinal = effect.targetId.split("-")
        targets = (texts if prefix == "text" else shots).get(int(ordinal), [])
        if effect.kind == "fade_in":
            targets = [1]
        elif effect.kind == "fade_out":
            targets = [len(tracks["video"])]
        elif effect.kind in ("dissolve", "wipe_left", "wipe_right"):
            targets = targets[:1] if targets and targets[0] > 1 else []
        for target in targets:
            updated.append(effect.model_copy(update={"targetId": f"{prefix}-{target}"}))
    return edit_effects(updated, {}, tracks)


def motion(clip: VideoClip, items: list[Data], effects: list[Data], fps: float) -> VideoClip:
    """在原生画面上做中心缩放，转场叠入前镜末帧，保持原始音轨、切点和总时长不变。"""
    starts = [item["timeline_window"]["start"] / 1000 for item in items]
    zooms: dict[int, str] = {}
    transitions: dict[int, Data] = {}
    for effect in effects:
        if effect["kind"].startswith(("text_", "fade_")):
            continue
        index = int(effect["targetId"].split("-")[1]) - 1
        if effect["kind"].startswith("zoom_"):
            zooms[index] = effect["kind"]
        else:
            transitions[index] = effect
    if not zooms and not transitions:
        return clip

    def zoom(frame: np.ndarray, index: int, t: float) -> np.ndarray:
        """用 Pillow 直接采样中心区域，避免逐帧生成超出画布的大图。"""
        # MoviePy 的淡入淡出会在渐变区间返回浮点 RGB 帧。
        frame = frame.astype(np.uint8, copy=False)
        if index not in zooms:
            return frame
        window = items[index]["timeline_window"]
        fraction = (t * 1000 - window["start"]) / (window["end"] - window["start"])
        if zooms[index] == "zoom_out":
            fraction = 1 - fraction
        inset = min(1, max(0, fraction)) * 0.06
        height, width = frame.shape[:2]
        box = (width * inset, height * inset, width * (1 - inset), height * (1 - inset))
        return np.asarray(Image.fromarray(frame).resize((width, height), Image.Resampling.BICUBIC, box=box))

    @lru_cache(maxsize=1)
    def outgoing(index: int) -> np.ndarray:
        """缓存当前转场需要的唯一底图，避免反复跳转解码或按片长堆积帧。"""
        t = max(starts[index - 1], starts[index] - 1 / fps)
        return zoom(clip.get_frame(t), index - 1, t)

    def frame_at(get_frame: Callable[[float], np.ndarray], t: float) -> np.ndarray:
        """MoviePy 仅变换当前输出帧，声音和字幕不参与画面转场。"""
        index = max(0, bisect_right(starts, t) - 1)
        transition = transitions.get(index)
        elapsed = (t - starts[index]) * 1000
        if not transition or elapsed >= transition["durationMs"]:
            return zoom(get_frame(t), index, t)
        before = outgoing(index)
        after = zoom(get_frame(t), index, t)
        ratio = elapsed / transition["durationMs"]
        if transition["kind"] == "dissolve":
            return np.asarray(Image.blend(Image.fromarray(before), Image.fromarray(after), ratio))
        edge = round(after.shape[1] * ratio)
        if transition["kind"] == "wipe_right":
            return np.concatenate((after[:, :edge], before[:, edge:]), axis=1)
        edge = after.shape[1] - edge
        return np.concatenate((before[:, :edge], after[:, edge:]), axis=1)

    return clip.transform(frame_at)


def animate(clip: ImageClip, effect: Data, height: int) -> ImageClip:
    """复用原生字幕的位置与透明度蒙版，在本条字幕的局部时间内执行动效。"""
    seconds = effect["durationMs"] / 1000
    if effect["kind"] == "text_rise":
        x, y = clip.pos(0)

        def position(t: float) -> tuple[str, float]:
            """随局部时间减速上浮，到达原排版位置后停止。"""
            return x, y + height * 0.065 * max(0, 1 - t / seconds) ** 2

        clip = clip.with_position(position)
    return clip.with_effects([vfx.CrossFadeIn(seconds), vfx.CrossFadeOut(seconds)])


class EffectsPipeline(RenderVideoPipeline):
    """在 FireRed 原生渲染管线的底片合成点加入画面与字幕特效，同一轮只编码一次。"""

    def __init__(self, pipeline: RenderVideoPipeline, tracks: Data, style: Data) -> None:
        """每轮效果独立绑定当前稿，避免编辑并发造成片段或样式串用。"""
        super().__init__(server_cache_dir=pipeline._server_cache_dir, font_info_path=pipeline.font_info_path)
        self.effects = tracks.get("effects", [])
        self.decorations = tracks.get("decorations", [])
        self.subtitles = tracks["subtitles"]
        self.style = style
        self.draw_titles = (any(item.get("appearance") for item in self.subtitles) or
                            any(effect["kind"].startswith("text_") for effect in self.effects))

    def _build_base_video_concat(self, **kwargs: Any) -> tuple[VideoClip, list[VideoClip], float]:
        """复用原生首尾渐变和拼接，保持字幕绘制顺序与样式。"""
        kwargs["transition_rec"] = [
            {"position": "opening" if fx["kind"] == "fade_in" else "ending",
             "type": fx["kind"], "duration": fx["durationMs"]}
            for fx in self.effects if fx["kind"].startswith("fade_")
        ]
        media = StyledMedia(kwargs["cache"], kwargs["canvas_size"])
        kwargs["cache"] = media
        kwargs["video_items"] = media.bind(kwargs["video_items"])
        try:
            base, resources, fps = super()._build_base_video_concat(**kwargs)
        except Exception:
            for source in media.raw.values():
                source.close()
            raise
        resources.extend(media.raw.values())
        base = motion(base, kwargs["video_items"], self.effects, fps)
        animated = {fx["targetId"]: fx for fx in self.effects if fx["kind"].startswith("text_")}
        if not self.draw_titles and not self.decorations:
            return base, resources, fps
        renderer = StyledTitles(font_path=self._fontname2path[self.style.get("typeface", "Noto")])
        layers = [base]
        layers.extend(decoration_clip(item, kwargs["canvas_size"]) for item in self.decorations)
        if self.draw_titles:
            for number, item in enumerate(self.subtitles, 1):
                effect = animated.get(f"text-{number}")
                for title in renderer.titles(item, kwargs["canvas_size"], self.style):
                    layers.append(animate(title, effect, base.h) if effect else title)
        resources.extend(layers)
        return CompositeVideoClip(layers).with_duration(kwargs["final_duration_s"]), resources, fps
