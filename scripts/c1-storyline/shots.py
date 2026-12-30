"""C1 轻量镜头检测。保留 FireRed 的 split_shots 契约，FFmpeg 只回传时间点，不另存视频。"""

from __future__ import annotations

import subprocess
from pathlib import Path
from typing import Any

from open_storyline.config import Settings
from open_storyline.nodes.core_nodes.base_node import BaseNode
from open_storyline.nodes.core_nodes.split_shots import (
    SplitShotsNode,
    enforce_shot_duration_constraints_on_split_points_seconds,
)
from open_storyline.nodes.node_summary import NodeSummary
from open_storyline.utils.register import NODE_REGISTRY


def scene_times(video: Path | None) -> list[float]:
    """单线程检测小尺寸代理帧的切点。启动检查使用两段纯色画面，不读取门店文件。"""
    source = (["-protocol_whitelist", "file", "-i", str(video)] if video is not None else
              ["-f", "lavfi", "-i", "color=black:s=32x32:r=20:d=1,drawbox=enable='gte(t,0.5)':color=white:t=fill"])
    # 20 fps 的时间基下，三帧中值抑制单帧闪光，并把输出时间对齐到窗口中心。
    filters = ("setpts=PTS-STARTPTS,fps=20,scale=320:320:force_original_aspect_ratio=decrease:"
               "force_divisible_by=2,format=yuv420p,tmedian=radius=1,setpts=PTS+1,"
               "scdet=threshold=3:sc_pass=1,metadata=mode=print:key=lavfi.scd.time:file=-")
    # sc_pass 仅输出候选切点。限制异常素材的候选总数，超限时不能误用半份检测结果。
    raw = subprocess.check_output([
        "ffmpeg", "-v", "error", "-nostdin", "-threads", "1", "-filter_threads", "1", *source,
        "-map", "0:v:0", "-an", "-vf", filters, "-frames:v", "2049", "-f", "null", "-",
    ], stderr=subprocess.DEVNULL, timeout=45, text=True)
    cuts = [float(row.partition("=")[2]) for row in raw.splitlines() if row.startswith("lavfi.scd.time=")]
    if len(cuts) > 2048:
        raise ValueError("镜头变化过于密集")
    return cuts


@NODE_REGISTRY.register()
class StudioShots(SplitShotsNode):
    """复用上游的节点、图片、跳过模式和时长约束。只按授权原片上的区间划分虚拟镜头。"""

    def __init__(self, server_cfg: Settings) -> None:
        """直接初始化通用节点，避免上游构造时载入 TransNet 和 Torch。"""
        BaseNode.__init__(self, server_cfg)

    def _process_video_media_item(
        self, *, media_id: str, media_item: dict[str, Any], output_directory: Path,
        starting_clip_index: int, node_summary: NodeSummary, min_shot_duration_milliseconds: int,
        max_shot_duration_milliseconds: int,
    ) -> tuple[list[dict[str, Any]], int]:
        """理解与规划节点均按 source_ref 读原片，保留精确边界，避免流复制吸附到关键帧。"""
        original = self._build_clip_without_splitting(media_item, starting_clip_index, node_summary)
        ref = original["source_ref"]
        duration = ref["duration"]
        whole = [original], starting_clip_index + 1
        if duration < 2 * min_shot_duration_milliseconds:
            return whole
        try:
            cuts = scene_times(Path(original["path"]))
        except (subprocess.SubprocessError, ValueError):
            node_summary.add_warning(f"{media_id} 自动检测未完成，保留整段原片。")
            return whole
        if not cuts:
            return whole
        times = enforce_shot_duration_constraints_on_split_points_seconds(
            cuts, total_duration_milliseconds=duration,
            min_shot_duration_milliseconds=min_shot_duration_milliseconds,
            max_shot_duration_milliseconds=max_shot_duration_milliseconds,
        )
        bounds = [0, *(round(t * 1000) for t in times), duration]
        clips = []
        for start, end in zip(bounds, bounds[1:]):
            clips.append({
                **original, "clip_id": self._format_clip_id(starting_clip_index + len(clips)),
                "source_ref": {**ref, "start": start, "end": end, "duration": end - start},
            })
        return clips, starting_clip_index + len(clips)
