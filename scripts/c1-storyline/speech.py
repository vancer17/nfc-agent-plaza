"""C1 逐句编辑。识别使用成片时钟，实际裁剪回到原片与已有轨道，保留可编辑快照。"""

from __future__ import annotations

import copy
from pathlib import Path
import subprocess
import sys
from typing import Any, TYPE_CHECKING

from layers import layer_assets
from revisions import delete_ranges, read_snapshot
from visuals import apply_style

if TYPE_CHECKING:
    from open_storyline.config import Settings

Data = dict[str, Any]
Delivery = tuple[Data, Data | None, Path | None]


def transcribe(path: Path, model_dir: Path, duration: int) -> list[Data]:
    """用 FireRed 同系的 FunASR 量化模型在本机检测人声、识别字词并按语音时间戳分句。"""
    import av
    import numpy as np

    if not path.is_absolute() or path.is_symlink() or not path.is_file() or duration <= 0:
        raise ValueError("成片不可用")
    duration = min(duration, 600_000)  # AAC 末端补齐不应让十分钟成片超出渲染时限。
    with av.open(str(path), format="mov", options={"protocol_whitelist": "file"}) as clip:
        if not clip.streams.audio:
            return []
    # 直接取成片原声。FireRed 默认音频门限会截断轻声句尾，不能据此确定删句边界。
    raw = subprocess.check_output([
        "ffmpeg", "-v", "error", "-nostdin", "-protocol_whitelist", "file", "-f", "mov", "-i", str(path),
        "-map", "0:a:0", "-t", str(duration / 1000), "-ar", "16000", "-ac", "1", "-f", "s16le", "pipe:1",
    ], timeout=90)
    pcm = np.frombuffer(raw, dtype="<i2").astype(np.float32) / 32768
    if len(pcm) < 1600 or not pcm.any():
        return []

    # 仅在明确请求转写时载入独立依赖。预先核验路径，禁止上游缺模型时自行下载或导出。
    if not all((model_dir / key / "model_quant.onnx").is_file() for key in ("zh", "vad", "punc")):
        raise FileNotFoundError("未安装本地语音识别模型")
    sys.path.insert(0, str(model_dir / "packages"))
    from funasr_onnx import CT_Transformer, Fsmn_vad, Paraformer

    vad = Fsmn_vad(model_dir / "vad", quantize=True, intra_op_num_threads=2)
    speech = vad(pcm)
    if not speech or not speech[0]:
        return []
    recognizer = Paraformer(model_dir / "zh", quantize=True, intra_op_num_threads=2)
    punctuation = CT_Transformer(model_dir / "punc", quantize=True, intra_op_num_threads=2)
    lines: list[Data] = []
    for offset, stop in speech[0]:
        for row in recognizer(pcm[offset * 16:stop * 16]):
            words = row["preds"].split()
            if not words:
                continue
            stamps = row["timestamp"]
            _, marks = punctuation(row["preds"])
            text = ""
            for index, (word, stamp, mark) in enumerate(zip(words, stamps, marks, strict=True)):
                if not text:
                    begin = int(offset + max(0, stamp[0]))
                if text and text[-1].isascii() and word[0].isascii():
                    text += " "
                text += word
                char = punctuation.punc_list[mark]
                if char in "，。？、":
                    text += char
                if char not in "，。？" and index + 1 < len(words):
                    continue
                end = int(min(duration, stop, offset + stamp[1]))
                if begin >= end or (lines and begin < lines[-1]["endMs"]) or len(lines) >= 500:
                    raise ValueError("口播时间无法与成片对齐")
                lines.append({"id": f"speech-{len(lines) + 1}", "startMs": begin, "endMs": end, "text": text})
                text = ""
    return lines


def edit_lines(original: Data, lines: list[Data]) -> Data:
    """对服务端还原的逐句文字执行确认操作。仅修字时不重排镜头和声音，删除时保留停顿和无声画面。"""
    tracks = copy.deepcopy(original)
    length = tracks["video"][-1]["timeline_window"]["end"]
    if not 1 <= len(lines) <= 500:
        raise ValueError("请选择要编辑的字幕")
    captions = tracks["subtitles"]
    if captions and len(captions) != len(lines):
        raise ValueError("字幕与当前版本不符")
    deleted: list[tuple[int, int]] = []
    tracks["subtitles"] = []
    for index, line in enumerate(lines, 1):
        start, end = line["startMs"], line["endMs"]
        if not 0 <= start < end <= length or not line["text"].strip():
            raise ValueError("无效的口播范围或文字")
        if captions:
            window = captions[index - 1]["timeline_window"]
            if line["id"] != f"text-{index}" or (start, end) != (window["start"], window["end"]):
                raise ValueError("字幕位置已变更")
        elif line["id"] != f"speech-{index}":
            raise ValueError("未找到这句口播")
        row = captions[index - 1] if captions else {}
        tracks["subtitles"].append({**row, "text": line["text"], "timeline_window": {"start": start, "end": end}})
        apply_style(tracks["subtitles"][-1], "appearance", None)
        if line.get("deleted"):
            deleted.append((start, end))
    if len(deleted) == len(lines):
        raise ValueError("请至少保留一句")
    if deleted:
        # 面板按句确认，用户未勾选的相邻句不得被顺带裁去。
        for line in lines:
            if not line.get("deleted") and any(a < line["endMs"] and line["startMs"] < b for a, b in deleted):
                raise ValueError("要保留的字幕和删段重叠，未修改原片")
        delete_ranges(tracks, deleted)
    return tracks


class RenderProgress:
    """把 FireRed 的编码进度回调转换为一次安全的工作进程通知，不输出调用方消息。"""

    started = False

    async def report_progress(self, progress: float, total: float | None, message: str | None) -> None:
        """只有实际进入编码时才向前端报告开始渲染。"""
        if not self.started:
            print("render_video", file=sys.__stdout__, flush=True)
            self.started = True


async def render_snapshot(cfg: Settings, job: Data, sources: Data, tracks: Data, style: Data, reply: str) -> Delivery:
    """从已授权的素材和编辑快照直接调用 FireRed 节点，界面确定性操作无需再调用语言模型。"""
    from open_storyline.nodes.node_state import NodeState
    from open_storyline.nodes.node_summary import NodeSummary
    from studio import SESSION, StudioMedia, StudioRender, delivery

    if job.get("approved") or job.get("readOnly"):
        raise ValueError("本轮不能直接提交编辑")
    state = NodeState(SESSION, "direct", "zh", NodeSummary(auto_console=False), None, RenderProgress())
    files = [{"path": str(cfg.project.media_dir / alias), "orig_path": alias, "orig_md5": None} for alias in sources]
    media = await StudioMedia(cfg).process(state, {"inputs": files})
    rendered = await StudioRender(cfg).process(state, {
        **style, "variant": job.get("variant"), "load_media": media, "plan_timeline": {"tracks": tracks}, "authorizedLayers": layer_assets(job),
    })
    return delivery(rendered, reply, sources)


async def speech_request(cfg: Settings, job: Data, sources: Data, model_dir: Path) -> Delivery:
    """识别结果只附属于当前版本，只有显式提交的改字或删句才渲染新稿。"""
    action = job["speech"]
    if action["action"] == "transcribe":
        # 服务端只向此分支挂载正在预览的那份成片，识别不依赖可编辑快照或原始素材。
        preview = job["preview"]
        print("local_asr", file=sys.__stdout__, flush=True)
        lines = transcribe(Path(preview["path"]), model_dir, preview["durationMs"])
        reply = f"识别到 {len(lines)} 句口播，可以逐句校对或剪辑。" if lines else "没有识别到清晰的人声，原片保持不变。"
        return {"reply": reply, "transcript": lines}, None, None
    if action["action"] != "edit":
        raise ValueError("不支持的口播操作")
    aliases = {item["id"]: key for key, item in sources.items()}
    snapshot = read_snapshot(job["baseDir"], aliases)
    tracks = edit_lines(snapshot["tracks"], action["lines"])
    count = sum(bool(line.get("deleted")) for line in action["lines"])
    reply = f"已剪掉 {count} 句并同步调整画面和声音。" if count else "已更新字幕，保留原声与镜头时长。"
    return await render_snapshot(cfg, job, sources, tracks, snapshot["style"], reply)
