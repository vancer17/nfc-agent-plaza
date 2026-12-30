"""C1 声音处理。配乐复用 FireRed 的混音轨。需要独立处理前景声时用 FFmpeg 合成，保留视频流。"""

from __future__ import annotations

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


class Sound(BaseModel):
    """可重放的声音设置，直接操作提交整份，对话可只提供修改项。"""

    model_config = ConfigDict(extra="forbid", strict=True)
    denoise: bool = Field(default=False, description="减轻原声和配音中的持续底噪")
    normalize: bool = Field(default=False, description="统一前景声响度")
    duck: bool = Field(default=False, description="当前景人声响起时自动压低独立配乐")
    musicId: str | None = Field(default=None, pattern=r"^music_[0-9a-f-]{36}$",
                                description="仅可选择本轮授权的 music 素材 id，null 表示移除")
    volume: int = Field(default=25, ge=0, le=100, description="配乐音量百分比，0 表示移除")


def edit_sound(tracks: Data, patch: Sound, assets: Data, *, replace: bool = False) -> None:
    """只采纳本轮可用的配乐标识。删除以空轨表达，避免上游将音量零替换成默认音量。"""
    prior = {} if replace else tracks.get("sound", {})
    sound = Sound.model_validate({**prior, **patch.model_dump(exclude_unset=True)})
    if not sound.volume:
        sound.musicId = None
    if sound.musicId and assets.get(sound.musicId, {}).get("kind") != "music":
        raise ValueError("请使用本次已授权的配乐")
    tracks["sound"] = sound.model_dump(exclude_none=True)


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
    if has_foreground(params) and (sound.denoise or sound.normalize or (sound.duck and music)):
        # 先由上游合成对齐时间线的原声和配音，保留独立背景声，避免降噪、响度或侧链作用到错误音轨。
        return partial(mix, sound, music)
    if music:
        tracks["bgm"] = [{"path": str(music), "source_window": {"start": 0, "end": asset["durationMs"]}}]
        params["bgm_volume_scale"] = sound.volume / 100
    return None


def mix(sound: Sound, music: Path | None, video: Path) -> None:
    """仅使用固定滤镜和已校验数值。原生视频流直接复制，成功后再替换本任务的临时渲染结果。"""
    with av.open(str(video)) as media:
        stream = media.streams.video[0]
        if not media.streams.audio or not stream.duration or not stream.time_base:
            raise ValueError("渲染结果缺少前景声音或时长")
        duration = float(stream.duration * stream.time_base)
    target = video.with_suffix(".mix.mp4")
    args = ["ffmpeg", "-nostdin", "-n", "-loglevel", "error", "-protocol_whitelist", "file", "-i", str(video)]
    filters = []
    if sound.denoise:
        # afftdn 的频域窗口会延后 25 毫秒。补足尾帧并消除延迟，避免处理后的口型和字幕漂移。
        filters.extend(["aresample=48000", "apad=pad_dur=0.025", "afftdn=nr=9:nf=-42",
                        "atrim=start=0.025", "asetpts=PTS-STARTPTS"])
    if sound.normalize:
        filters.append("loudnorm=I=-16:TP=-1.5:LRA=11")
    filters.extend(["aresample=48000", "apad", f"atrim=duration={duration:.6f}"])
    graph = "[0:a:0]" + ",".join(filters)
    if music:
        args.extend(["-stream_loop", "-1", "-protocol_whitelist", "file", "-i", str(music)])
        graph += "[front];[1:a:0]aresample=48000,volume=" + str(sound.volume / 100)
        if sound.duck:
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
    return await render_snapshot(cfg, job, sources, tracks, snapshot["style"], "已更新声音设置，保留原镜头和字幕。")
