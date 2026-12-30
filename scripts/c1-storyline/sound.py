"""C1 声音处理。配乐复用 FireRed 的混音轨。需要独立处理前景声时用 FFmpeg 合成，保留视频流。"""

from __future__ import annotations

import asyncio
from functools import partial
from pathlib import Path
import subprocess
from typing import Any, Callable, TYPE_CHECKING

import av
from pydantic import BaseModel, ConfigDict, Field

if TYPE_CHECKING:
    from open_storyline.config import Settings
    from speech import Delivery

Data = dict[str, Any]


class Level(BaseModel):
    """独立配乐的局部绝对音量，按最终成片毫秒数，左闭右开。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    startMs: int = Field(ge=0, lt=600000)
    endMs: int = Field(gt=0, le=600000)
    volume: int = Field(ge=0, le=100)


class Sound(BaseModel):
    """可重放的声音设置，直接操作提交整份，对话可只提供修改项。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    muteOriginal: bool | None = Field(default=None, description="只静音视频内嵌声音，保留独立配音与音效")
    startMs: int | None = Field(default=None, ge=0, lt=600000, description="成片中配乐入点，默认片头")
    endMs: int | None = Field(default=None, gt=0, le=600000, description="成片中配乐出点，默认片尾")
    offsetMs: int | None = Field(default=None, ge=0, lt=600000, description="原曲从第几毫秒开始播放，曲末循环")
    fadeInMs: int | None = Field(default=None, ge=0, le=600000, description="配乐淡入毫秒数")
    fadeOutMs: int | None = Field(default=None, ge=0, le=600000, description="配乐淡出毫秒数")
    levels: list[Level] | None = Field(default=None, max_length=8,
        description="按成片时间依次调节局部配乐百分比，区间不能重叠。空数组清除")
    denoise: bool = Field(default=False, description="减轻原声和配音中的持续底噪")
    normalize: bool = Field(default=False, description="统一前景声响度")
    duck: bool = Field(default=False, description="当前景人声响起时自动压低独立配乐")
    musicId: str | None = Field(default=None, pattern=r"^music_[0-9a-f-]{36}$",
                                description="仅可选择本轮授权的 music 素材 id，null 表示移除")
    volume: int = Field(default=25, ge=0, le=100, description="配乐音量百分比，0 表示移除")


def edit_sound(tracks: Data, patch: Sound, assets: Data, *, replace: bool = False) -> None:
    """只采纳本轮可用的配乐标识。删除以空轨表达，避免上游将音量零替换成默认音量。"""
    prior = {} if replace else tracks.get("sound", {})
    updated = {**prior, **patch.model_dump(exclude_unset=True)}
    if updated.get("musicId") != prior.get("musicId") and "offsetMs" not in patch.model_fields_set:
        updated.pop("offsetMs", None)
    # 之前移除了配乐再选曲时，不能让空轨的零音量把新曲也静默删除。
    if patch.musicId and not prior.get("musicId") and "volume" not in patch.model_fields_set:
        updated["volume"] = patch.volume
    sound = Sound.model_validate(updated)
    if not sound.volume:
        sound.musicId = None
    if sound.musicId and assets.get(sound.musicId, {}).get("kind") != "music":
        raise ValueError("请使用本次已授权的配乐")
    if not sound.musicId:
        sound = Sound(denoise=sound.denoise, normalize=sound.normalize, muteOriginal=sound.muteOriginal, volume=0)
    elif tracks.get("video"):
        check_music(sound, tracks["video"][-1]["timeline_window"]["end"], assets[sound.musicId]["durationMs"])
    tracks["sound"] = sound.model_dump(exclude_none=True)


def check_music(sound: Sound, duration: int, track_ms: int) -> None:
    """助手和面板都只能提交与当前版本、实际曲目匹配的区间。"""
    start, end = sound.startMs or 0, sound.endMs or duration
    if (sound.offsetMs or 0) >= track_ms or not start < end <= duration:
        raise ValueError("配乐入点或出点超出原曲或成片范围")
    if (sound.fadeInMs or 0) + (sound.fadeOutMs or 0) > end - start:
        raise ValueError("配乐淡入、淡出总长超过配乐区间")
    for part in sound.levels or []:
        if not start <= part.startMs < part.endMs <= end:
            raise ValueError("请按成片顺序在配乐范围内设置局部音量，区间不能重叠")
        start = part.endMs


def trim_music(tracks: Data, shift: Callable[[int], int], length: int) -> None:
    """按句删段后配乐保持连续播放，音量区间跟随画面，完全删掉的配乐区间不再出声。"""
    settings = tracks.get("sound", {})
    if not settings.get("musicId"):
        return
    start, end = shift(settings.get("startMs", 0)), shift(settings.get("endMs", length))
    if start >= end:
        edit_sound(tracks, Sound(volume=0), {})
        return
    if "startMs" in settings:
        settings["startMs"] = start
    if "endMs" in settings:
        settings["endMs"] = end
    if "levels" in settings:
        settings["levels"] = [{**part, "startMs": shift(part["startMs"]), "endMs": shift(part["endMs"])}
                              for part in settings["levels"] if shift(part["startMs"]) < shift(part["endMs"])]
    fades = settings.get("fadeInMs", 0) + settings.get("fadeOutMs", 0)
    if fades > end - start:
        for key in ("fadeInMs", "fadeOutMs"):
            if key in settings:
                settings[key] = settings[key] * (end - start) // fades


def has_foreground(params: Data) -> bool:
    """只计算成片实际保留的原声或独立配音，背景音乐不能单独触发降噪或侧链选项。"""
    tracks = params["plan_timeline"]["tracks"]
    used = {shot["source_path"] for shot in tracks["video"]}
    return bool(tracks.get("voiceover") or (params.get("include_video_audio") and any(
        item["metadata"].get("has_audio") and item["path"] in used for item in params["load_media"]["media"]
    )))


def prepare_sound(params: Data, assets: Data) -> Callable[[Path], None] | None:
    """向渲染副本注入路径，快照不携带背景轨文件。无处理需求时沿用原生裁剪、循环及混音。"""
    tracks = params["plan_timeline"]["tracks"]
    sound = Sound.model_validate(tracks.get("sound", {}))
    if tracks.get("bgm"):
        raise ValueError("不接受未绑定的配乐轨")
    music = None
    if sound.musicId and sound.volume:
        asset = assets.get(sound.musicId, {})
        if asset.get("kind") != "music" or asset["id"] != sound.musicId:
            raise ValueError("配乐已不可用")
        music = Path(asset["path"])
        if (not music.is_absolute() or music.is_symlink() or not music.is_file()
                or music.suffix != ".m4a" or not 1000 <= asset["durationMs"] <= 600000):
            raise ValueError("授权音频不可用")
        check_music(sound, tracks["video"][-1]["timeline_window"]["end"], asset["durationMs"])
    if sound.muteOriginal is not None:
        params["include_video_audio"] = not sound.muteOriginal
    if music and (sound.startMs or sound.endMs or sound.offsetMs or sound.fadeInMs or sound.fadeOutMs or sound.levels):
        return partial(mix, sound, music)
    if has_foreground(params) and (sound.denoise or sound.normalize or (sound.duck and music)):
        # 先由上游合成对齐时间线的原声和配音，保留独立背景声，避免降噪、响度或侧链作用到错误音轨。
        return partial(mix, sound, music)
    if music:
        tracks["bgm"] = [{"path": str(music), "source_window": {"start": 0, "end": asset["durationMs"]}}]
        params["bgm_volume_scale"] = sound.volume / 100
    return None


def music_filters(sound: Sound, duration: float) -> str:
    """循环原曲并截取指定片段，先做首尾渐变，再按成片时钟单独调整背景轨。"""
    delay = sound.startMs or 0
    end = min(duration, sound.endMs / 1000) if sound.endMs else duration
    seconds = end - delay / 1000
    if seconds <= 0:
        raise ValueError("配乐区间短于可渲染时长")
    graph = [f"aresample=48000,atrim=start={(sound.offsetMs or 0) / 1000}:duration={seconds:.6f}", "asetpts=PTS-STARTPTS"]
    if sound.fadeInMs:
        graph.append(f"afade=t=in:st=0:d={sound.fadeInMs / 1000}")
    if sound.fadeOutMs:
        graph.append(f"afade=t=out:st={max(0, seconds - sound.fadeOutMs / 1000):.6f}:d={sound.fadeOutMs / 1000}")
    gain = str(sound.volume / 100)
    for part in sound.levels or []:
        condition = f"gte(t,{part.startMs / 1000})*lt(t,{part.endMs / 1000})"
        gain = f"if({condition},{part.volume / 100},{gain})"
    # atrim 后 adelay 的前置静音帧可能没有时间戳。先按样本数重排，再用成片时间选取音量。
    graph.extend([f"adelay={delay}:all=1", "asetpts=N/SR/TB", f"volume='{gain}':eval=frame", "apad", f"atrim=duration={duration:.6f}"])
    return ",".join(graph)


def mix(sound: Sound, music: Path | None, video: Path) -> None:
    """仅使用固定滤镜和已校验数值。原生视频流直接复制，成功后再替换本任务的临时渲染结果。"""
    with av.open(str(video)) as media:
        stream = media.streams.video[0]
        foreground = bool(media.streams.audio)
        if (not foreground and not music) or not stream.duration or not stream.time_base:
            raise ValueError("渲染结果缺少前景声音或时长")
        duration = float(stream.duration * stream.time_base)
    target = video.with_suffix(".mix.mp4")
    args = ["ffmpeg", "-nostdin", "-n", "-loglevel", "error", "-protocol_whitelist", "file", "-i", str(video)]
    filters = []
    if sound.denoise and foreground:
        # afftdn 的频域窗口会延后 25 毫秒。补足尾帧并消除延迟，避免处理后的口型和字幕漂移。
        filters.extend(["aresample=48000", "apad=pad_dur=0.025", "afftdn=nr=9:nf=-42",
                        "atrim=start=0.025", "asetpts=PTS-STARTPTS"])
    if sound.normalize and foreground:
        filters.append("loudnorm=I=-16:TP=-1.5:LRA=11")
    filters.extend(["aresample=48000", "apad", f"atrim=duration={duration:.6f}"])
    graph = ("[0:a:0]" if foreground else "anullsrc=r=48000:cl=stereo,") + ",".join(filters)
    if music:
        args.extend(["-stream_loop", "-1", "-protocol_whitelist", "file", "-i", str(music)])
        graph += "[front];[1:a:0]" + music_filters(sound, duration)
        if sound.duck and foreground:
            # 仅用人声主要频段作为侧链参考，原声仍保留全频带。无前景时直接恢复指定音量。
            graph += ("[bed];[front]asplit[front1][key];[key]highpass=f=120,lowpass=f=4000[speech];"
                      "[bed][speech]sidechaincompress=threshold=0.025:ratio=8:attack=35:release=350[quiet];"
                      "[front1][quiet]")
        else:
            graph += "[bed];[front][bed]"
        graph += "amix=inputs=2:duration=first:normalize=0"
    graph += ",alimiter=limit=0.95:level=false:latency=true[out]"
    args.extend(["-filter_complex_threads", "2", "-filter_complex", graph, "-map", "0:v:0", "-map", "[out]",
                 "-c:v", "copy", "-c:a", "aac", "-ar", "48000", "-b:a", "160k", "-movflags", "+faststart", str(target)])
    try:
        subprocess.run(args, check=True, timeout=120, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        target.replace(video)
    finally:
        target.unlink(missing_ok=True)


async def sound_request(cfg: Settings, job: Data, sources: Data) -> Delivery:
    """将已确认的设置应用于服务端选定的基础版本，镜头、字幕和源素材保持可编辑。"""
    from layers import layer_assets
    from revisions import read_snapshot
    from speech import render_snapshot

    snapshot = read_snapshot(job["baseDir"], {item["id"]: key for key, item in sources.items()})
    tracks = snapshot["tracks"]
    edit_sound(tracks, Sound.model_validate(job["sound"]), layer_assets(job), replace=True)
    result = await render_snapshot(cfg, job, sources, tracks, snapshot["style"], "已更新声音设置，保留原镜头和字幕。")
    # 已有成片提供画面流。声音只取自刚才重建的分轨，绝不把旧版的混合音频再叠进去。
    if job.get("preview"):
        video = result[2]
        target = video.with_suffix(".remux.mp4")
        args = ["ffmpeg", "-nostdin", "-n", "-loglevel", "error", "-protocol_whitelist", "file", "-i",
                job["preview"]["path"], "-protocol_whitelist", "file", "-i", str(video), "-map", "0:v:0",
                "-map", "1:a:0?", "-c", "copy", "-movflags", "+faststart", str(target)]
        try:
            await asyncio.to_thread(subprocess.run, args, check=True, timeout=120, stderr=subprocess.DEVNULL)
            target.replace(video)
        finally:
            target.unlink(missing_ok=True)
    return result
