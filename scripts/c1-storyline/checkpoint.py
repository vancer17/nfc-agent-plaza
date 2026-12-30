"""C1 把 FireRed 已完成的分析和选镜结果带到同一任务的下一次尝试。只保存可重建依赖的 JSON。"""

from __future__ import annotations

import json
from pathlib import Path
import re
from typing import Any

from open_storyline.nodes.node_schema import GenerateScriptOutput, GroupClipsOutput, SubtitleUnit
from open_storyline.storage.agent_memory import ArtifactMeta, ArtifactStore
from run import save_json

Data = dict[str, Any]
# 固定版 FireRed 中后一个节点均依赖前一个。可选工作稿独立于节点前缀，手工剪辑可只依赖 load_media。
STEPS = ("load_media", "split_shots", "understand_clips", "filter_clips", "group_clips", "generate_script")
MAX_BYTES = 4 * 1024 * 1024
INVALID = (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError, OverflowError)


def media_nodes(nodes: Data, aliases: dict[str, str], restore: bool) -> Data:
    """保存时只留稳定素材编号及分镜区间，恢复时用本轮别名重建原生节点所需的路径。"""
    by_alias = {name: key for key, name in aliases.items()}
    media: list[Data] = []
    files: dict[str, str] = {}
    facts: Data = {}
    for i, item in enumerate(nodes["load_media"]["media"], 1):
        key = item["assetId"] if restore else by_alias[item["path"]]
        mid, kind = item["media_id"], item["media_type"]
        meta = {k: item["metadata"][k] for k in ("width", "height")}
        if kind == "video":
            meta.update({k: item["metadata"][k] for k in ("duration", "fps", "has_audio", "audio_sample_rate_hz")})
        if (mid != f"media_{i:04d}" or kind not in ("video", "image") or
                not all(type(n) in (int, float, bool) for n in meta.values()) or
                min(meta["width"], meta["height"]) <= 0 or (kind == "video" and meta["duration"] <= 0)):
            raise ValueError("原片信息异常")
        files[mid] = aliases[key]
        facts[mid] = (kind, meta)
        media.append({"media_id": mid, "media_type": kind, "metadata": meta,
                      **({"path": aliases[key]} if restore else {"assetId": key})})
    if not media or len(media) != len(aliases) or set(files.values()) != set(by_alias):
        raise ValueError("素材范围发生变化")
    result: Data = {"load_media": {"media": media}}
    if "split_shots" not in nodes:
        return result

    clips = []
    for i, item in enumerate(nodes["split_shots"]["clips"], 1):
        ref = item["source_ref"]
        mid = ref["media_id"]
        path = files[mid]
        kind, meta = facts[mid]
        if (item["clip_id"] != f"clip_{i:04d}" or item["kind"] != kind
                or (not restore and item["path"] != path)):
            raise ValueError("镜头来源错误")
        span = {"media_id": mid, "width": meta["width"], "height": meta["height"]}
        clip = {"clip_id": item["clip_id"], "kind": item["kind"], "source_ref": span}
        if item["kind"] == "video":
            start, end = ref["start"], ref["end"]
            if not 0 <= start < end <= meta["duration"]:
                raise ValueError("镜头超出原片")
            span.update(start=start, end=end, duration=end - start)
            clip["fps"] = meta["fps"]
        if restore:
            clip["path"] = path
        clips.append(clip)
    if not clips:
        raise ValueError("镜头为空")
    result["split_shots"] = {"clips": clips}
    return result


def project(nodes: Data, aliases: dict[str, str], *, restore: bool) -> Data:
    """只保留连续且引用一致的原生产物。筛选结果复用画面描述，避免持久化两份可能分歧的文案。"""
    if not nodes or set(nodes) != set(STEPS[:len(nodes)]):
        raise ValueError("任务步骤不连续")
    result = media_nodes(nodes, aliases, restore)
    if "understand_clips" not in nodes:
        return result

    clips = result["split_shots"]["clips"]
    analysis = nodes["understand_clips"]
    captions = []
    for clip, desc in zip(clips, analysis["clip_captions"], strict=True):
        text = desc["caption"]
        if (clip["clip_id"] != desc["clip_id"] or not isinstance(text, str) or not text.strip()
                or text.startswith("Error:") or text == "no caption"):
            raise ValueError("画面分析未完成")
        captions.append({"clip_id": clip["clip_id"], "caption": text, "aes_score": float(desc.get("aes_score", -1)),
                         "source_ref": {"media_id": clip["source_ref"]["media_id"]}})
    overall = analysis["overall"]
    # 上游可能在汇总失败时将原始异常拼入 overall。已完成的单镜头分析仍然可用。
    result["understand_clips"] = {"clip_captions": captions,
                                  "overall": overall if isinstance(overall, str) and not overall.startswith("Error:") else ""}
    if "filter_clips" not in nodes:
        return result

    selected = nodes["filter_clips"]["selected"]
    chosen = set(selected)
    if not isinstance(selected, list) or not selected or not chosen <= {c["clip_id"] for c in clips}:
        raise ValueError("选镜不完整")
    result["filter_clips"] = {"selected": selected}
    if restore:
        result["filter_clips"]["clip_captions"] = [
            {**desc, "duration": clip["source_ref"].get("duration", 2000) / 1000}
            for clip, desc in zip(clips, captions, strict=True)
        ]
    if "group_clips" not in nodes:
        return result

    groups = GroupClipsOutput.model_validate(nodes["group_clips"], strict=True).model_dump()["groups"]
    if not groups or any(g["group_id"] != f"group_{i:04d}" or not g["clip_ids"] or
                         not set(g["clip_ids"]) <= chosen for i, g in enumerate(groups, 1)):
        raise ValueError("镜头分组无效")
    result["group_clips"] = {"groups": groups}
    if "generate_script" in nodes:
        script = GenerateScriptOutput.model_validate(nodes["generate_script"], strict=True).model_dump()
        for group, part in zip(groups, script["group_scripts"], strict=True):
            if part["group_id"] != group["group_id"] or not part["raw_text"].strip() or not part["subtitle_units"]:
                raise ValueError("文案与分组不对应")
            part["subtitle_units"] = [SubtitleUnit.model_validate(unit, strict=True).model_dump()
                                      for unit in part["subtitle_units"]]
        result["generate_script"] = script
    return result


class ProgressStore(ArtifactStore):
    """沿用原生节点缓存及依赖注入。只有工作进程核定了输入范围的普通任务才保留跨轮进度。"""

    def __init__(self, folder: Path, session: str) -> None:
        """进度限本次尝试，未配置或校验未通过时保持原生执行。"""
        super().__init__(folder, session)
        self.restored: tuple[str, ...] = ()
        self.replan_after = 0.0
        self.restored_draft = False
        self._draft: Data | None = None
        self._stale: set[str] = set()
        self._steps: Data = {}
        self._checkpoint: Path | None = None

    def enable_progress(self, job: Data, aliases: dict[str, str]) -> Data | None:
        """核对只读回执后按依赖顺序写入新工作区，不沿用旧的元数据、绝对路径或工具摘要。"""
        key = job.get("checkpointKey")
        if (not isinstance(key, str) or not re.fullmatch("[0-9a-f]{64}", key) or not aliases or not job.get("outputDir")
                or job.get("readOnly") or job.get("publish") or (job.get("baseDir") and job.get("reference"))):
            return
        self._scope = key
        self._inputs = aliases.copy()
        self._checkpoint = Path(job["outputDir"]) / "checkpoint.json"
        if not job.get("resumeCheckpoint"):
            return
        try:
            path = Path(job["resumeCheckpoint"])
            if (not path.is_absolute() or path == self._checkpoint or path.is_symlink()
                    or not path.is_file() or path.stat().st_size > MAX_BYTES):
                return
            data = json.loads(path.read_bytes())
            if data["checkpointKey"] != key:
                return
            steps = project(data["nodes"], self._inputs, restore=True)
            # 只读回当前投影能生成的结构，拒绝夹带的路径、文件内容或未知字段。
            if project(steps, self._inputs, restore=False) != data["nodes"]:
                return
            json.dumps(steps, ensure_ascii=False, allow_nan=False).encode()
        except INVALID:
            return
        for name, payload in steps.items():
            super().save_result(self.session_id, name, {"artifact_id": self.generate_artifact_id(name),
                                                       "summary": "已恢复", "tool_excute_result": payload})
        self._steps = steps
        self.restored = tuple(steps)
        # 工作稿还要在 StudioStore 里核对图层、配乐和当前原片，不直接交给原生存储。
        return data.get("draft")

    def dependencies(self, name: str) -> tuple[Data | None, ...]:
        """原生工具可能并发运行。传回启动时的上游结果，供提交之前核对是否已被替换。"""
        if not self._checkpoint:
            return ()
        if name in ("plan_timeline_pro", "revise_timeline", "render_video"):
            # 并发重选即使得到相同描述，已作废的旧时间线也不能由迟到的编辑或渲染重新提交。
            return ({"replan_after": self.replan_after}, *self._steps.values())
        if name in STEPS:
            return tuple(self._steps.get(key) for key in STEPS[:STEPS.index(name)])
        return ()

    def get_latest_meta(self, *, node_id: str, session_id: str) -> ArtifactMeta | None:
        """让原生 NodeManager 在上游改变后只取有效结果，缺失依赖仍走原生工具循环。"""
        if node_id in self._stale:
            return None
        return super().get_latest_meta(node_id=node_id, session_id=session_id)

    def save_result(self, session_id: str, node_id: str, data: Data,
                    search_media_dir: Path | None = None) -> ArtifactMeta:
        """先由 FireRed 确认工具产物，重做一步即废弃旧的下游，重复加载同一组原片除外。"""
        meta = super().save_result(session_id, node_id, data, search_media_dir)
        if self._checkpoint and node_id in STEPS:
            payload = data["tool_excute_result"]
            if node_id == "load_media" and node_id in self._steps:
                # 新加载可能多带 orig_path 等临时字段。只比较实际保存的素材和媒体属性。
                try:
                    before = media_nodes({node_id: self._steps[node_id]}, self._inputs, False)
                    if before == media_nodes({node_id: payload}, self._inputs, False):
                        return meta
                except INVALID:
                    pass
            if self._draft or "group_clips" in self._steps:
                self.replan_after = meta.created_at
            self._draft = None
            self.restored_draft = False
            self._stale.discard(node_id)
            for child in STEPS[STEPS.index(node_id) + 1:]:
                self._stale.add(child)
                self._steps.pop(child, None)
            self._steps[node_id] = payload
            self._persist()
        return meta

    def _persist(self) -> None:
        """只原子提交验证通过的最长连续前缀。超限、不可用或写入失败不打断当前创作。"""
        if not self._checkpoint:
            return
        for n in range(len(self._steps), 0, -1):
            try:
                nodes = project({k: self._steps[k] for k in STEPS[:n]}, self._inputs, restore=False)
                record = {"checkpointKey": self._scope, "nodes": nodes}
                if self._draft:
                    complete = {**record, "draft": self._draft}
                    if len(json.dumps(complete, ensure_ascii=False, allow_nan=False).encode()) <= MAX_BYTES:
                        save_json(self._checkpoint, complete)
                        return
                if len(json.dumps(record, ensure_ascii=False, allow_nan=False).encode()) <= MAX_BYTES:
                    save_json(self._checkpoint, record)
                    return
            except INVALID:
                continue
        try:
            self._checkpoint.unlink(missing_ok=True)
        except OSError:
            pass
