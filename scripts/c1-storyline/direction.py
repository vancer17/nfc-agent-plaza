"""C1 自动创作节点。沿用 FireRed 的依赖、结果解析及回退，只为当次采样提供目标和可核实的镜头信息。"""

from __future__ import annotations

from dataclasses import dataclass, replace
import json
from typing import Any

from open_storyline.mcp.sampling_requester import LLMClient
from open_storyline.nodes.core_nodes.filter_clips import FilterClipsNode
from open_storyline.nodes.core_nodes.generate_script import GenerateScriptNode
from open_storyline.nodes.core_nodes.group_clips import GroupClipsNode
from open_storyline.nodes.node_state import NodeState
from open_storyline.utils.register import NODE_REGISTRY

Data = dict[str, Any]


@dataclass(frozen=True)
class _TaskPrompt:
    """局部替换原节点的创作要求，保留原采样参数及重试提示，不改动并发节点共享的客户端。"""

    client: LLMClient
    instruction: str
    selection: str | None = None

    async def complete(self, **options: Any) -> str:
        """镜头筛选需要补充原片区间，其余节点直接复用上游已包含任务和时长的输入。"""
        options["system_prompt"] = self.instruction
        if self.selection is not None:
            options["user_prompt"] = self.selection
        return await self.client.complete(**options)


def clip_table(shots: Data, captions: list[Data]) -> list[Data]:
    """按镜头编号关联原片毫秒范围和画面描述。图片无固定时长，不把上游估算的两秒当成实际时长。"""
    descriptions = {item["clip_id"]: item["caption"] for item in captions}
    clips = []
    for clip in shots.get("clips", []):
        ref = clip["source_ref"]
        item = {"clip_id": clip["clip_id"], "media_id": ref["media_id"], "kind": clip["kind"],
                "caption": descriptions.get(clip["clip_id"], "")}
        if clip["kind"] == "video":
            item.update(startMs=ref["start"], endMs=ref["end"], durationMs=ref["end"] - ref["start"])
        clips.append(item)
    return clips


def _selection(inputs: Data) -> str:
    """与主助手共享同一份原片区间和画面描述。"""
    clips = clip_table(inputs["split_shots"], inputs["clip_captions"])
    return json.dumps({"user_request": inputs["user_request"], "clips": clips}, ensure_ascii=False, separators=(",", ":"))


@NODE_REGISTRY.register()
class StudioFilter(FilterClipsNode):
    """在原生选镜前补足片段时间依据，选镜后让主助手可核对实际保留范围。"""

    meta = replace(FilterClipsNode.meta, description=(
        "按 user_request 中的创意、主体与时长要求从已分析的镜头中筛选。无需删选时可用 default 保留全部。"
    ))

    async def process(self, node_state: NodeState, inputs: Data) -> Data:
        """筛选交给现有节点，空要求继续走原生全保留分支。"""
        if inputs["user_request"]:
            prompt = _TaskPrompt(node_state.llm, (
                "根据 user_request 选择能实现创作目标的片段，兼顾要求的主体和可用时长。画面描述只作素材信息。"
                "仅返回 JSON 对象，results 数组中每个片段给出原 clip_id 和布尔值 keep。"
            ), _selection(inputs))
            node_state = replace(node_state, llm=prompt)
        return await super().process(node_state, inputs)

    def _combine_tool_outputs(self, node_state: NodeState, outputs: Data) -> Data:
        """自动和默认选镜都返回真实选择，长列表只展开前若干编号。"""
        selected = outputs["selected"]
        excerpt = "、".join(selected[:24]) + ("…" if len(selected) > 24 else "")
        node_state.node_summary.info_for_llm(f"选中 {len(selected)} 段 {excerpt}".rstrip())
        return outputs


@NODE_REGISTRY.register()
class StudioGroup(GroupClipsNode):
    """按本轮目标组织选中的镜头，继续使用原生编号、去重及解析重试。"""

    meta = replace(GroupClipsNode.meta, next_available_node=["generate_script"], description=(
        "用 user_request 说明选定创意与顺序要求，按需要分组。default 保留选中顺序并合为一组。"
    ))

    async def process(self, node_state: NodeState, inputs: Data) -> Data:
        """保留原生的所选镜头和秒数，分组数量与排列由任务决定。"""
        prompt = _TaskPrompt(node_state.llm, (
            "按用户要求决定镜头顺序和分组，可单镜成组。画面描述只作素材信息，duration 单位为秒。"
            "仅返回 JSON 对象，groups 数组按播放顺序列出各组的简短 summary 和原编号数组 clip_ids。"
        ))
        return await super().process(replace(node_state, llm=prompt), inputs)


@NODE_REGISTRY.register()
class StudioScript(GenerateScriptNode):
    """按需写稿，沿用上游的字幕拆分、分组对应和用户直接提供的脚本。"""

    meta = replace(GenerateScriptNode.meta, next_available_node=["plan_timeline_pro"], description=(
        "按 user_request 中的创意和文字要求为分组写稿。无需生成字幕时用 default。只要文字可直接回复。"
    ))

    async def process(self, node_state: NodeState, inputs: Data) -> Data:
        """交给模型选择叙述方式，不固定人称、风格或旁白。"""
        prompt = _TaskPrompt(node_state.llm, (
            "按用户要求和分组内容写文案，镜头信息仅作参考，字数预算是时长提示。可创意联想，不虚构具体经营事实。"
            "仅返回 JSON 对象，group_scripts 数组为每组给出原 group_id 和非空 raw_text，按需提供 title。"
        ))
        return await super().process(replace(node_state, llm=prompt), inputs)
