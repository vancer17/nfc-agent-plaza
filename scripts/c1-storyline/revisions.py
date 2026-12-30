"""C1 在 FireRed 的原生时间线节点上补充已交付稿恢复及精确修改，快照中不保存素材路径。"""

from __future__ import annotations

import copy
import json
from pathlib import Path
from typing import Any

from pydantic import BaseModel, ConfigDict, Field
from open_storyline.nodes.core_nodes.base_node import BaseNode, NodeMeta
from open_storyline.nodes.node_state import NodeState
from open_storyline.storage.agent_memory import ArtifactMeta, ArtifactStore
from open_storyline.utils.register import NODE_REGISTRY
from effects import Effect, edit_effects

Data = dict[str, Any]


class Shot(BaseModel):
    """镜头使用内部素材别名或已授权的历史镜头。时长与原片取样范围可以分别调整。"""

    model_config = ConfigDict(extra="forbid")
    source: str = Field(description="素材别名，如 m1.mp4，或历史镜头编号，如 v2-1")
    startMs: int | None = Field(default=None, ge=0, description="原片中取样开始位置，毫秒")
    endMs: int | None = Field(default=None, gt=0, description="原片中取样结束位置，毫秒")
    durationMs: int | None = Field(default=None, gt=0, le=600000, description="在新作品中播放多久，毫秒")


class Caption(BaseModel):
    """可编辑字幕的位置是相对于当前作品开头的毫秒数。"""

    model_config = ConfigDict(extra="forbid")
    text: str = Field(min_length=1, max_length=500)
    startMs: int = Field(ge=0)
    endMs: int = Field(gt=0)


class ReviseInput(BaseModel):
    """任何一条轨道均可省略，避免模型在只修改文字时重写底片。"""

    video: list[Shot] | None = Field(default=None, min_length=1, max_length=500, description="按播放顺序提交新镜头列表，省略保留画面")
    subtitles: list[Caption] | None = Field(default=None, max_length=500, description="新字幕列表，省略保留现有字幕，空数组清空")
    effects: list[Effect] | None = Field(default=None, max_length=1000, description=(
        "整份特效列表，省略继承，[] 撤掉全部。镜头可同时有一种缩放和一种转场。局部修改时保留其他效果"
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
        cursor += duration
    return clips


@NODE_REGISTRY.register()
class RevisionNode(BaseNode):
    """作为原生 plan_timeline 的另一种输入，面向明确修改和跨版本引用。"""

    meta = NodeMeta(
        name="revise_timeline", node_id="revise_timeline", node_kind="plan_timeline", priority=1,
        description=(
            "精确修改或新建时间线。改字、加减特效、指定片段时长、替换或复用旧镜头时优先用此工具，"
            "无需重新生成文案或分组。先 load_media，成功后直接调用 render_video。"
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
        patch = ReviseInput.model_validate(inputs)
        tracks = copy.deepcopy(inputs.get("basis")) or {"video": [], "subtitles": [], "voiceover": [], "bgm": []}
        if patch.video is not None:
            files = {Path(item["path"]).name: item for item in inputs["load_media"]["media"]}
            tracks["video"] = revision_shots(patch.video, inputs["historyShots"], files)
        if not tracks["video"]:
            raise ValueError("请先安排镜头")
        length = tracks["video"][-1]["timeline_window"]["end"]
        if patch.subtitles is not None:
            tracks["subtitles"] = [
                {"text": item.text, "timeline_window": {"start": item.startMs, "end": item.endMs}}
                for item in patch.subtitles
            ]
        for item in tracks["subtitles"]:
            window = item["timeline_window"]
            if not 0 <= window["start"] < window["end"] <= length:
                raise ValueError(f"字幕需在成片范围内，当前总时长为 {length} ms")
        tracks["effects"] = edit_effects(patch.effects, inputs.get("basis") or {}, tracks)
        node_state.node_summary.info_for_llm(
            f"时间线共 {length} ms，{len(tracks['video'])} 个镜头，{len(tracks['subtitles'])} 条字幕，"
            f"{len(tracks['effects'])} 个特效。完成编辑后调用 render_video。"
        )
        return {"tracks": tracks}


def read_snapshot(directory: str, aliases: dict[str, str]) -> Data:
    """只从服务端绑定的版本目录加载快照，所有源文件都必须重新匹配本次授权。"""
    path = Path(directory) / "snapshot.json"
    if not path.is_absolute() or path.is_symlink() or path.stat().st_size > 16 * 1024 * 1024:
        raise ValueError("版本快照不可用")
    data = json.loads(path.read_text(encoding="utf-8"))
    for item in data["tracks"]["video"]:
        item["source"] = aliases[item.pop("assetId")]
    return data


class StudioStore(ArtifactStore):
    """用原生 ArtifactStore 收集本轮工具产物。历史版本只提供受限的可编辑轨道。"""

    def __init__(self, folder: Path, session: str, job: Data, sources: Data) -> None:
        """将基础稿还原为渲染节点的可用依赖，把旧稿片段按稳定版号索引。"""
        super().__init__(folder, session)
        self.shots: Data = {}
        self.snapshot: Data = {}
        self.aliases = {item["id"]: name for name, item in sources.items()}
        self.context: Data = {}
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
        self.context[f"第{version}版"] = {"镜头": outline, "字幕": texts, "特效": tracks.get("effects", [])}

    def plan_time(self) -> float:
        """比较工具产物更新时间，避免修改文案后又把上一次时间线导出。"""
        return max((meta.created_at for meta in self.plans()), default=0.0)

    def plans(self) -> list[ArtifactMeta]:
        """同一时刻只取两类时间线中各自最新的产物。"""
        candidates = [self.get_latest_meta(session_id=self.session_id, node_id=name)
                      for name in ("revise_timeline", "plan_timeline_pro")]
        return [meta for meta in candidates if meta]

    def current_tracks(self) -> Data:
        """精确编辑与原生自动剪辑共用最新的成功时间线。"""
        prior = max(self.plans(), key=lambda meta: meta.created_at, default=None)
        return self.load_result(prior.artifact_id)[1]["payload"]["tracks"] if prior else {}
