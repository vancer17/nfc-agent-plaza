"""C1 在 FireRed 的原生时间线节点上补充已交付稿恢复及精确修改，快照中不保存素材路径。"""

from __future__ import annotations

import asyncio
import copy
import json
from math import isfinite
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field
from open_storyline.nodes.core_nodes.base_node import BaseNode, NodeMeta
from open_storyline.nodes.node_state import NodeState
from open_storyline.storage.agent_memory import ArtifactMeta
from open_storyline.utils.register import NODE_REGISTRY
from checkpoint import INVALID, ProgressStore
from generation import available_generation
from effects import Effect, edit_effects, retarget
from layers import AudioEffect, Decoration, Voice, edit_layers, layer_assets
from sound import Sound, edit_sound, trim_music
from visuals import Appearance, Look, apply_style

Data = dict[str, Any]
# 长时间线交给通用计算按需查看，避免在每次工具回执和后续消息中展开。
INLINE_INDEX_LIMIT = 4000


class Shot(BaseModel):
    """镜头使用内部素材别名或已授权的历史镜头。时长与原片取样范围可以分别调整。"""

    model_config = ConfigDict(extra="forbid")
    look: Look | None = None
    source: str = Field(description="素材别名，如 m1.mp4，或历史镜头编号，如 v2-1")
    startMs: int | None = Field(default=None, ge=0, description="原片中取样开始位置，毫秒")
    endMs: int | None = Field(default=None, gt=0, description="原片中取样结束位置，毫秒")
    durationMs: int | None = Field(default=None, gt=0, le=600000, description="只在变速或静态图片定长时指定。视频的 durationMs 会把完整取样区间变速到此时长，正常裁剪请只给 startMs、endMs")


class Caption(BaseModel):
    """可编辑字幕的位置是相对于当前作品开头的毫秒数。"""

    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=500)
    appearance: Appearance | None = None
    startMs: int = Field(ge=0)
    endMs: int = Field(gt=0)


class CutRange(BaseModel):
    """按编辑前成片的时间删段。同一次调用的各区间同时生效。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    startMs: int = Field(ge=0, description="成片中开始删除的毫秒数，包含此刻")
    endMs: int = Field(gt=0, le=600000, description="成片中停止删除的毫秒数，此刻起保留")


class ChangeCaption(BaseModel):
    """只修改指定字幕的文字或排版，保留时间和动画。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(pattern=r"^text-[1-9][0-9]{0,2}$", description="当前独立字幕编号，从 text-1 开始")
    text: str | None = Field(default=None, min_length=1, max_length=500, description="仅改排版时省略文字")
    appearance: Appearance | None = None
    resetStyle: bool = Field(default=False, description="先清除本句局部样式")


class ChangeShot(BaseModel):
    """按当前镜头编号调整构图与调色。未指定的参数不变。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(pattern=r"^shot-[1-9][0-9]{0,2}$")
    look: Look | None = None
    resetStyle: bool = Field(default=False, description="先清除该镜头局部调整，保留转场动效")


class ReplaceShot(BaseModel):
    """保留目标镜头的时间位置和时长，替换来源。新视频按原速播放，图片显示至镜头结束。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    id: str = Field(pattern=r"^shot-[1-9][0-9]{0,2}$", description="当前成片中的镜头编号，从 shot-1 开始")
    source: str = Field(min_length=1, description="授权素材别名或历史镜头编号，例如 m2.mp4 或 v1-2")
    startMs: int | None = Field(default=None, ge=0, description="原片取样起点，默认从素材或历史镜头开头取")
    endMs: int | None = Field(default=None, gt=0, description="默认按目标长度截取。显式区间须等长")


class ReviseInput(BaseModel):
    """任何一条轨道均可省略，避免模型在只修改文字时重写底片。"""

    revision: int | None = Field(default=None, ge=0, strict=True, description=(
        "本轮工作时间线修订号，首次为 0 可省略。后续修改须传上次成功编排或修改回执中的 revision，按最新编号和时间定位"
    ))
    deleteRanges: list[CutRange] | None = Field(default=None, min_length=1, max_length=500, description=(
        "只列要删的成片区间。使用操作前的成片毫秒，不得重叠或删除全片。其余内容自动保留并同步前移"
    ))
    updateSubtitles: list[ChangeCaption] | None = Field(default=None, min_length=1, max_length=500, description=(
        "仅列需要修改的字幕，使用本次修改前的 text-N。可改字或设置位置、字号、颜色和关键词强调"
    ))
    updateShots: list[ChangeShot] | None = Field(default=None, min_length=1, max_length=500, description=(
        "只列要裁切、偏移焦点、放大或调色的 shot-N。编号来自本次修改前的时间线，不影响独立字幕、标志和原声"
    ))
    replaceShots: list[ReplaceShot] | None = Field(default=None, min_length=1, max_length=500, description=(
        "等时替换指定 shot-N，使用操作前的镜头编号。保留其他镜头和图层"
    ))
    video: list[Shot] | None = Field(default=None, min_length=1, max_length=500, description=(
        "新建或整轨重排时传完整列表。每段用 source 填素材别名（如 m1.mp4），startMs、endMs 为原片区间。"
        "不传 id。新建镜头时将构图调色写入每段的 look。局部删段用 deleteRanges，等时换镜头用 replaceShots"
    ))
    subtitles: list[Caption] | None = Field(default=None, max_length=500, description=(
        "只有修改字幕文案或显示时间时才传。[] 清空，仅文字动效请省略此字段"
    ))
    effects: list[Effect] | None = Field(default=None, max_length=1000, description=(
        "整份特效列表，省略继承，[] 撤掉全部。镜头可同时有一种缩放和一种转场。局部修改时保留其他效果"
    ))
    sound: Sound | None = Field(default=None, description="声音设置。只传调整项，省略继承。配乐仅选 music 图层。")
    voiceover: list[Voice] | None = Field(default=None, max_length=50, description=(
        "完整画外音轨，用已生成 voice 的 id，不接收音频文件名。省略继承，[] 清空"
    ))
    audioEffects: list[AudioEffect] | None = Field(default=None, max_length=32, description=(
        "完整音效轨，只用 effect 的 id，单位毫秒。省略继承，[] 清空。不影响背景音乐和配音"
    ))
    decorations: list[Decoration] | None = Field(default=None, max_length=50, description=(
        "叠在镜头上的完整贴纸列表，用已获准的 decoration 或门店标识 id。省略继承，[] 清空"
    ))


def revision_shots(items: list[Shot], old: Data, files: Data) -> list[Data]:
    """依据已授权素材的真实长度，将镜头引用变换为可供原生管线渲染的连续视频轨。"""
    clips: list[Data] = []
    cursor = 0
    for index, shot in enumerate(items, 1):
        prior = old.get(shot.source, {})
        source = prior.get("source", shot.source)
        if source not in files:
            raise ValueError("需要使用已提供的素材别名或历史镜头编号")
        media = files[source]
        meta = media["metadata"]
        image = media["media_type"] == "image"
        original = prior.get("source_window", {})
        start = shot.startMs if shot.startMs is not None else original.get("start", 0)
        end = shot.endMs if shot.endMs is not None else original.get("end", meta.get("duration", 3000))
        if not image and (start >= end or end > meta["duration"]):
            raise ValueError(f"镜头 {index} 超出原片范围 0–{meta['duration']} ms")
        if image:
            start, end = 0, shot.durationMs or end
        duration = shot.durationMs
        if duration is None and prior and shot.startMs is None and shot.endMs is None:
            duration = prior["timeline_window"]["duration"]
        duration = duration or end - start
        if duration < 40 or cursor + duration > 600000:
            raise ValueError("播放区间超出可渲染范围")
        clips.append({
            "clip_id": f"clip_{index:04}", "kind": media["media_type"], "source": source,
            "size": [meta["width"], meta["height"]], "fps": meta.get("fps"),
            "source_window": {"start": start, "end": end, "duration": end - start},
            "timeline_window": {"start": cursor, "end": cursor + duration, "duration": duration},
            "playback_rate": (end - start) / duration,
        })
        if prior.get("look"):
            clips[-1]["look"] = prior["look"].copy()
        apply_style(clips[-1], "look", shot.look)
        cursor += duration
    return clips


def split_track(items: list[Data], keep: list[tuple[int, int]], video: bool) -> tuple[list[Data], dict[int, list[int]]]:
    """按剩余成片区间求交，通过各段自身的速度反算原片时间。同一素材多次出现时各自映射。"""
    result: list[Data] = []
    targets: dict[int, list[int]] = {}
    for index, item in enumerate(items, 1):
        window, source = item["timeline_window"], item["source_window"]
        rate = item.get("playback_rate") or (source["end"] - source["start"]) / (window["end"] - window["start"])
        cursor = 0
        for left, right in keep:
            start, end = max(left, window["start"]), min(right, window["end"])
            if start < end:
                a = source["start"] + round((start - window["start"]) * rate)
                b = (source["end"] if end == window["end"] else
                     min(source["end"], source["start"] + round((end - window["start"]) * rate)))
                if b <= a:
                    raise ValueError("剩余片段短于原片可定位范围")
                part = {**item, "timeline_window": {"start": cursor + start - left, "end": cursor + end - left},
                        "source_window": {"start": a, "end": b}}
                if video:
                    part["clip_id"] = f"clip_{len(result) + 1:04}"
                    part["playback_rate"] = rate
                    part["timeline_window"]["duration"] = end - start
                    part["source_window"]["duration"] = b - a
                    targets.setdefault(index, []).append(len(result) + 1)
                result.append(part)
            cursor += right - left
    return result, targets


def delete_ranges(tracks: Data, deleted: list[tuple[int, int]]) -> None:
    """在本次编辑副本上一次性裁剪多段。所有位置都取自原成片，不受其他删段引起的时移影响。"""
    length = tracks["video"][-1]["timeline_window"]["end"]
    keep: list[tuple[int, int]] = []
    cursor = 0
    for start, end in sorted(deleted):
        if not 0 <= start < end <= length:
            raise ValueError(f"删段必须位于成片 0–{length} ms 内，且终点晚于起点")
        if start < cursor:
            raise ValueError("删除区间存在重叠")
        if cursor < start:
            keep.append((cursor, start))
        cursor = end
    if cursor < length:
        keep.append((cursor, length))
    if not keep:
        raise ValueError("不能剪掉整部作品")

    def shift(position: int) -> int:
        """把原时刻投影到剪辑后的成片，落入删段的边界贴到切点。"""
        return sum(max(0, min(position, right) - left) for left, right in keep)

    trim_music(tracks, shift, length)
    tracks["video"], shots = split_track(tracks["video"], keep, True)
    if not 1 <= len(tracks["video"]) <= 500:
        raise ValueError("剪辑后镜头数量超出范围")
    tracks["voiceover"], _ = split_track(tracks.get("voiceover", []), keep, False)
    if tracks.get("audioEffects"):
        tracks["audioEffects"], _ = split_track(tracks["audioEffects"], keep, False)
    texts: dict[int, list[int]] = {}
    # 跨越切点的静态层仅缩短时长。完全落入删段的字幕、贴纸和动效一并移除。
    for key in ("subtitles", "decorations"):
        kept: list[Data] = []
        for ordinal, layer in enumerate(tracks.get(key, []), 1):
            window = layer["timeline_window"]
            start, end = shift(window["start"]), shift(window["end"])
            if end > start:
                kept.append({**layer, "timeline_window": {"start": start, "end": end}})
                if key == "subtitles":
                    texts[ordinal] = [len(kept)]
        tracks[key] = kept
    tracks["effects"] = retarget(tracks.get("effects", []), shots, texts, tracks)


def replace_shot(old: Data, change: ReplaceShot, history: Data, files: Data) -> Data:
    """按原位置等时取样。沿用完整历史镜头时保留原速率，绝不自动变速来填补时长。"""
    duration = old["timeline_window"]["duration"]
    prior = history.get(change.source, {})
    media = files.get(prior.get("source", change.source))
    if media is None:
        raise ValueError("替换来源必须是已授权的素材或历史镜头")
    if media["media_type"] == "image":
        if change.startMs is not None or change.endMs is not None:
            raise ValueError("图片替换不需要取样范围")
        spec = Shot(source=change.source, durationMs=duration)
    elif prior and change.startMs is None and change.endMs is None and prior["timeline_window"]["duration"] == duration:
        spec = Shot(source=change.source)
    else:
        window = prior.get("source_window", {})
        start = change.startMs if change.startMs is not None else window.get("start", 0)
        end = change.endMs if change.endMs is not None else start + duration
        if end - start != duration:
            raise ValueError(f"等时替换需要 {duration} ms 的原片，变速请用完整视频轨")
        if prior and (start < window["start"] or end > window["end"]):
            raise ValueError("取样超出所选历史镜头的范围")
        spec = Shot(source=change.source, startMs=start, endMs=end)
    shot = revision_shots([spec], history, files)[0]
    if old.get("look"):
        shot["look"] = old["look"].copy()
    return {**shot, "clip_id": old["clip_id"], "timeline_window": old["timeline_window"]}


def edit_parts(tracks: Data, patch: ReviseInput, history: Data, files: Data) -> None:
    """通过本次提交前的序号定位，重复使用同一原片或相同文字也只影响指定位置。"""
    if not tracks["video"]:
        raise ValueError("请先选择一份可编辑的时间线")
    if any(value is not None for value in (
        patch.video, patch.subtitles, patch.effects, patch.voiceover, patch.decorations, patch.audioEffects
    )):
        raise ValueError("请分开提交局部修改和整轨重排")
    deleted = [(item.startMs, item.endMs) for item in patch.deleteRanges or []]
    seen: set[str] = set()

    def locate(items: list[Data], target: str) -> int:
        """拒绝过期、重复或同时被删段触及的目标，避免应用顺序影响结果。"""
        index = int(target.split("-")[1]) - 1
        if target in seen or index >= len(items):
            raise ValueError(f"{target} 不存在或重复指定")
        seen.add(target)
        window = items[index]["timeline_window"]
        if any(start < window["end"] and window["start"] < end for start, end in deleted):
            raise ValueError(f"{target} 与删段重叠，请分开提交修改")
        return index

    for caption in patch.updateSubtitles or []:
        position = locate(tracks["subtitles"], caption.id)
        item = tracks["subtitles"][position]
        if caption.text is not None:
            if not caption.text.strip():
                raise ValueError("字幕不可为空")
            item["text"] = caption.text
        elif not caption.resetStyle and not (caption.appearance and caption.appearance.model_dump(exclude_none=True)):
            raise ValueError("请指定要修改的字幕文字或样式")
        apply_style(item, "appearance", caption.appearance, caption.resetStyle)
    for shot in patch.updateShots or []:
        position = locate(tracks["video"], shot.id)
        if not shot.resetStyle and not (shot.look and shot.look.model_dump(exclude_none=True)):
            raise ValueError("请指定镜头构图或调色参数")
        apply_style(tracks["video"][position], "look", shot.look, shot.resetStyle)
    for replacement in patch.replaceShots or []:
        position = locate(tracks["video"], replacement.id)
        tracks["video"][position] = replace_shot(tracks["video"][position], replacement, history, files)
    if deleted:
        delete_ranges(tracks, deleted)


@NODE_REGISTRY.register()
class RevisionNode(BaseNode):
    """作为原生 plan_timeline 的另一种输入，面向明确修改和跨版本引用。"""

    meta = NodeMeta(
        name="revise_timeline", node_id="revise_timeline", node_kind="plan_timeline", priority=1,
        description=(
            "精确修改或新建时间线。局部删段用 deleteRanges，改字排版用 updateSubtitles，构图调色用 updateShots，等时换镜头用 replaceShots。"
            "可同时提交不相交的局部修改，不可与整轨操作混用。其余片段、图层及原速自动保留。"
            "不变的轨道必须省略，只改特效只传 effects，不要重写 video、subtitles。"
            "转场指向进入的镜头，例如第一、二镜头间叠化用 kind=dissolve、targetId=shot-2。"
            "尚未加载时先 load_media。继续修改时携带最新 revision，完成后调用 render_video 导出。"
        ),
        require_prior_kind=["load_media"], default_require_prior_kind=["load_media"],
        next_available_node=["render_video"],
    )
    input_schema = ReviseInput

    async def default_process(self, node_state: NodeState, inputs: Data) -> Data:
        """缺少用户明确修改时，不让自动补全的依赖意外创建编辑结果。"""
        raise ValueError("请明确修改的轨道")

    async def process(self, node_state: NodeState, inputs: Data) -> Data:
        """编辑原生轨道副本，旧稿与未涉及轨道保持独立。"""
        return self.apply(ReviseInput.model_validate(inputs), inputs)

    @staticmethod
    def apply(patch: ReviseInput, inputs: Data) -> Data:
        """交互编辑及未交付工作稿重建共用同一组轨道校验和原生时间线格式。"""
        tracks = copy.deepcopy(inputs.get("basis")) or {"video": [], "subtitles": [], "voiceover": [], "bgm": []}
        local = bool(patch.deleteRanges or patch.updateSubtitles or patch.replaceShots or patch.updateShots)
        files = {Path(item["path"]).name: item for item in inputs["load_media"]["media"]}
        if (not tracks["video"] and patch.video and patch.updateShots
                and not (patch.deleteRanges or patch.replaceShots or patch.updateSubtitles)):
            # 仅新建空稿时编号无歧义，允许同时按新镜头顺序调色。已有稿仍禁止把旧编号套到新轨道。
            tracks["video"] = revision_shots(patch.video, inputs["historyShots"], files)
            edit_parts(tracks, ReviseInput(updateShots=patch.updateShots), inputs["historyShots"], files)
            local = False
        elif local:
            edit_parts(tracks, patch, inputs["historyShots"], files)
        elif patch.video is not None:
            tracks["video"] = revision_shots(patch.video, inputs["historyShots"], files)
        if not tracks["video"]:
            raise ValueError("请先安排镜头")
        length = tracks["video"][-1]["timeline_window"]["end"]
        if patch.subtitles is not None:
            previous = tracks["subtitles"]
            tracks["subtitles"] = []
            for index, item in enumerate(patch.subtitles):
                window = {"start": item.startMs, "end": item.endMs}
                row = {"text": item.text, "timeline_window": window}
                if index < len(previous) and previous[index]["timeline_window"] == window:
                    row["appearance"] = previous[index].get("appearance", {})
                apply_style(row, "appearance", item.appearance)
                tracks["subtitles"].append(row)
        for item in tracks["subtitles"]:
            window = item["timeline_window"]
            if not 0 <= window["start"] < window["end"] <= length:
                raise ValueError(f"字幕需在成片范围内，当前总时长为 {length} ms")
        if local:
            # 局部编辑已按旧序号精确重定位，禁止按文字或原片相似度再次匹配。
            tracks.setdefault("effects", [])
        else:
            tracks["effects"] = edit_effects(patch.effects, inputs.get("basis") or {}, tracks)
        if patch.sound is not None:
            edit_sound(tracks, patch.sound, inputs["layerInfo"])
        edit_layers(tracks, patch.voiceover, patch.decorations, inputs["layerInfo"], length, patch.audioEffects)
        return {"tracks": tracks}


def read_snapshot(directory: str, aliases: dict[str, str]) -> Data:
    """只从服务端绑定的版本目录加载快照，所有源文件都必须重新匹配本次授权。"""
    path = Path(directory) / "snapshot.json"
    if not path.is_absolute() or path.is_symlink() or path.stat().st_size > 16 * 1024 * 1024:
        raise ValueError("版本快照不可用")
    return bind_snapshot(json.loads(path.read_text(encoding="utf-8")), aliases)


def bind_snapshot(data: Data, aliases: dict[str, str]) -> Data:
    """正式快照与工作稿都用稳定原件编号，读取副本时只使用此次授权的本地别名。"""
    for item in data["tracks"]["video"]:
        item["source"] = aliases[item.pop("assetId")]
    return data


def draft_snapshot(tracks: Data, aliases: dict[str, str]) -> Data:
    """将校验后的原生轨道转换为快照，丢弃仅属于本次工作区的媒体别名。"""
    by_name = {name: key for key, name in aliases.items()}
    snapshot = {"tracks": copy.deepcopy(tracks)}
    for item in snapshot["tracks"]["video"]:
        item["assetId"] = by_name[item.pop("source")]
    return snapshot


def rebuild_draft(tracks: Data, media: Data, layers: Data) -> Data:
    """从可编辑字段重建未交付轨道，用当前授权重验原片区间、字幕、特效、声音及所有图层。"""
    def interval(item: Data) -> Data:
        """用时间线实际入点和出点重建片段位置。"""
        window = item["timeline_window"]
        return {"startMs": window["start"], "endMs": window["end"]}

    def audio(item: Data) -> Data:
        """配音和音效均以源音频入点和目标区间重新核对可用时长。"""
        return {"assetId": item["assetId"], "offsetMs": item["source_window"]["start"], **interval(item)}

    if tracks.get("bgm"):
        raise ValueError("工作稿配乐须使用授权声音设置")
    patch = ReviseInput.model_validate({
        "video": [{"source": item["source"], "look": item.get("look"),
                   "startMs": item["source_window"]["start"], "endMs": item["source_window"]["end"],
                   "durationMs": item["timeline_window"]["duration"]} for item in tracks["video"]],
        "subtitles": [{"text": item["text"], "appearance": item.get("appearance"), **interval(item)}
                      for item in tracks["subtitles"]],
        "effects": tracks.get("effects", []), "sound": tracks.get("sound"),
        "voiceover": [audio(item) for item in tracks.get("voiceover", [])],
        "audioEffects": [{**audio(item), "gainPercent": item["gainPercent"], "fadeInMs": item["fadeInMs"],
                          "fadeOutMs": item["fadeOutMs"]} for item in tracks.get("audioEffects", [])],
        "decorations": [{**{k: v for k, v in item.items() if k != "timeline_window"}, **interval(item)}
                        for item in tracks.get("decorations", [])],
    }, strict=True)
    checked = RevisionNode.apply(patch, {"load_media": media, "historyShots": {}, "layerInfo": layers})["tracks"]
    for old, new in zip(tracks["video"], checked["video"], strict=True):
        if old["timeline_window"] != new["timeline_window"]:
            raise ValueError("工作稿时间线不连续")
        # 变速镜头经局部删段后，取样边界可能四舍五入到相邻毫秒，保留原来的播放速度。
        rate = old["playback_rate"]
        if (type(rate) not in (float, int) or not isfinite(rate) or rate <= 0
                or abs(rate * new["timeline_window"]["duration"] - new["source_window"]["duration"]) > 1):
            raise ValueError("工作稿镜头速度与原片区间不匹配")
        new["playback_rate"] = rate
    return checked


def timeline_index(tracks: Data) -> Data:
    """草稿和交付版本共用编号与时间投影，只给出素材别名，不暴露原始路径。"""
    clips = [{
        "id": f"shot-{index}", "source": item["source"],
        **({"look": item["look"]} if item.get("look") else {}),
        "startMs": item["timeline_window"]["start"], "endMs": item["timeline_window"]["end"],
        "sourceStartMs": item["source_window"]["start"], "sourceEndMs": item["source_window"]["end"],
    } for index, item in enumerate(tracks.get("video", []), 1)]
    subtitles = [{
        "id": f"text-{index}", "text": item["text"],
        **({"appearance": item["appearance"]} if item.get("appearance") else {}),
        "startMs": item["timeline_window"]["start"], "endMs": item["timeline_window"]["end"],
    } for index, item in enumerate(tracks.get("subtitles", []), 1)]
    return {"durationMs": clips[-1]["endMs"] if clips else 0, "clips": clips, "subtitles": subtitles}


class StudioStore(ProgressStore):
    """用原生 ArtifactStore 收集本轮工具产物。历史版本只提供受限的可编辑轨道。"""

    def __init__(self, folder: Path, session: str, job: Data, sources: Data) -> None:
        """将基础稿还原为渲染节点的可用依赖，把旧稿片段按稳定版号索引。"""
        super().__init__(folder, session)
        self.variant = job.get("variant")
        self.shots: Data = {}
        self.snapshot: Data = {}
        self.pending_render: str | None = None
        self.edit_lock = asyncio.Lock()
        self.revision = 0
        self.edit_attempt = 0
        self.repairing = False
        self.render_receipt: tuple[str, str] | None = None
        self.candidates: list[Data] = []
        self.generated = layer_assets(job)
        self.standalone: Data | None = None
        self.capabilities = available_generation(job, bool(sources))
        self.approved_id = (job.get("approved") or {}).get("assetId")
        self.layer_info = {
            key: {k: asset[k] for k in ("kind", "durationMs", "name") if k in asset}
            for key, asset in self.generated.items()
        }
        self.aliases = {item["id"]: name for name, item in sources.items()}
        self.context: Data = {}
        self.catalog: list[list[int]] = []
        if job.get("baseDir"):
            self.snapshot = read_snapshot(job["baseDir"], self.aliases)
            self.add_version(job["baseVersion"], self.snapshot)
            self.save_result(session, RevisionNode.meta.node_id, {
                "artifact_id": self.generate_artifact_id("revise_timeline"),
                "summary": "基础版本", "tool_excute_result": {"tracks": self.snapshot["tracks"]},
            })
        for ref in job.get("versionRefs") or []:
            try:
                self.add_version(ref["version"], read_snapshot(ref["dir"], self.aliases))
            except (KeyError, ValueError, FileNotFoundError):
                # 不再有权读取的旧稿不参与引用，不能影响仍有权限的基础稿。
                continue
        saved = self.enable_progress(job, self.aliases)
        if saved:
            try:
                tracks = bind_snapshot(copy.deepcopy(saved), self.aliases)["tracks"]
                checked = rebuild_draft(tracks, self._steps["load_media"], self.layer_info)
                # 拒绝额外路径、未声明的轨道和不一致的时长。失效工作稿不影响可用的原片分析。
                if draft_snapshot(checked, self.aliases) == saved:
                    json.dumps(checked, ensure_ascii=False, allow_nan=False).encode()
                    self.save_result(session, RevisionNode.meta.node_id, {
                        "artifact_id": self.generate_artifact_id("revise_timeline"),
                        "summary": "上轮未导出的工作稿", "tool_excute_result": {"tracks": checked},
                    })
                    self._draft = saved
                    self.restored_draft = True
            except INVALID:
                pass
        if self.restored:
            self._persist()

    def save_draft(self) -> None:
        """仅在本轮成功写入时间线后保存。无效调用不进入此处，也不会触发导出或分配版号。"""
        if not self._checkpoint or self.upstream_time() > self.plan_time():
            return
        try:
            tracks = rebuild_draft(self.current_tracks(), self._steps["load_media"], self.layer_info)
            self._draft = draft_snapshot(tracks, self._inputs)
        except INVALID:
            # 未通过完整轨道校验的修改不可覆盖上一份有效工作稿。
            return
        self._persist()

    def add_version(self, version: int, snapshot: Data) -> None:
        """只暴露轻量镜头索引和文字轨，模型无需知道其他版本所在的物理地址。"""
        tracks = snapshot["tracks"]
        outline = []
        for index, item in enumerate(tracks["video"], 1):
            key = f"v{version}-{index}"
            self.shots[key] = item
            outline.append([key, item["source"], item["source_window"]["start"],
                            item["source_window"]["end"], item["timeline_window"]["duration"]])
        texts = [[item["text"], item["timeline_window"]["start"], item["timeline_window"]["end"]]
                 for item in tracks["subtitles"]]
        self.context["索引说明"] = (
            "镜头各列为历史编号、素材别名、原片起止毫秒、成片时长毫秒。字幕各列为文字、成片起止毫秒。"
            "当前稿镜头按顺序为 shot-1、shot-2 等，字幕按顺序为 text-1、text-2 等。"
        )
        self.context[f"第{version}版"] = {
            "声音设置": tracks.get("sound"),
            "局部画面": {f"shot-{i}": s["look"] for i, s in enumerate(tracks["video"], 1) if s.get("look")},
            "局部排版": {f"text-{i}": s["appearance"] for i, s in enumerate(tracks["subtitles"], 1) if s.get("appearance")},
            "镜头": outline, "字幕": texts, "特效": tracks.get("effects", []),
            "配音": [{
                "assetId": item["assetId"], "startMs": item["timeline_window"]["start"],
                "endMs": item["timeline_window"]["end"], "offsetMs": item["source_window"]["start"],
            } for item in tracks.get("voiceover", [])],
            "音效": [{
                "assetId": item["assetId"], "startMs": item["timeline_window"]["start"],
                "endMs": item["timeline_window"]["end"], "offsetMs": item["source_window"]["start"],
                "gainPercent": item["gainPercent"], "fadeInMs": item["fadeInMs"], "fadeOutMs": item["fadeOutMs"],
            } for item in tracks.get("audioEffects", [])],
            "装饰": [{
                "assetId": item["assetId"], "startMs": item["timeline_window"]["start"],
                "endMs": item["timeline_window"]["end"], "position": item["position"],
                "widthPercent": item["widthPercent"],
                **{k: item[k] for k in ("xPercent", "yPercent", "opacityPercent") if k in item},
            } for item in tracks.get("decorations", [])],
        }
        duration = tracks["video"][-1]["timeline_window"]["end"] if outline else 0
        self.catalog.append([version, duration, len(outline), len(texts)])

    def version_summary(self, base: int | None) -> Data | None:
        """只把授权目录与当前基础版的必要信息发给模型，旧版详细内容留在只读沙箱。"""
        if not self.catalog:
            return None
        summary: Data = {
            "目录（版号、时长毫秒、镜头数、字幕数）": self.catalog,
            "按版查看": "用 compute_python 按需读取 /input/versions.json，键为第N版，使用索引中的历史镜头编号引用。",
        }
        current = self.context.get(f"第{base}版")
        if current and len(json.dumps(current, ensure_ascii=False)) <= INLINE_INDEX_LIMIT:
            summary.update({"基础版": current, "索引说明": self.context["索引说明"]})
        return summary

    def includes_approved(self, tracks: Data) -> bool:
        """交付前确认本轮付费素材已排入作品，历史素材不会触发重复生成。"""
        key = self.approved_id
        if not key:
            return True
        kind = self.generated[key]["kind"]
        if kind == "music":
            sound = tracks.get("sound") or {}
            return sound.get("musicId") == key and sound.get("volume", 0) > 0
        track = {"voice": "voiceover", "decoration": "decorations", "effect": "audioEffects"}.get(kind)
        if track:
            return any(item["assetId"] == key for item in tracks.get(track, []))
        return any(item["source"] == self.aliases[key] for item in tracks["video"])

    def draft(self) -> Data:
        """读取本轮实际生效的工作稿，修订号独立于商户看到的成片版号。"""
        tracks = self.current_tracks()
        layers = {key: tracks[key] for key in ("sound", "effects", "voiceover", "audioEffects", "decorations")
                  if tracks.get(key)}
        return {"revision": self.revision, **timeline_index(tracks), **layers}

    def plan_time(self) -> float:
        """比较工具产物更新时间，避免修改文案后又把上一次时间线导出。"""
        return max((meta.created_at for meta in self.plans()), default=0.0)

    def upstream_time(self) -> float:
        """文案或选镜变化后，时间线和成片都必须基于最新输入重新生成。"""
        changes = (self.get_latest_meta(session_id=self.session_id, node_id=name)
                   for name in ("generate_script", "group_clips"))
        return max((meta.created_at for meta in changes if meta), default=self.replan_after)

    def plans(self) -> list[ArtifactMeta]:
        """同一时刻只取两类时间线中各自最新的产物。"""
        candidates = [self.get_latest_meta(session_id=self.session_id, node_id=name)
                      for name in ("revise_timeline", "plan_timeline_pro")]
        return [meta for meta in candidates if meta]

    def current_tracks(self) -> Data:
        """精确编辑与原生自动剪辑共用最新的成功时间线。"""
        prior = max(self.plans(), key=lambda meta: meta.created_at, default=None)
        if prior and prior.created_at <= self.replan_after:
            return self.snapshot.get("tracks", {})
        return self.load_result(prior.artifact_id)[1]["payload"]["tracks"] if prior else {}
