"""百炼北京业务空间的音频适配。只处理已确认的单次请求，不在这里决定或重试消费。"""

from __future__ import annotations

import asyncio
import base64
import json
from pathlib import Path
import re
import subprocess
from typing import Any, Callable
import tempfile

import av
import httpx

Data = dict[str, Any]
MUSIC = "happyshrimp-2.0"
EFFECT = "qwen-audio-3.1-tts-next"
CAPTIONER = "qwen-audio-3.1-captioner"
ASR = "fun-asr-flash-2026-06-15"


def endpoint(workspace: str) -> str:
    """业务空间仅接受合法的单段域名前缀。"""
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{2,61}[a-z0-9]", workspace):
        raise ValueError("缺少北京业务空间")
    return f"https://{workspace}.cn-beijing.maas.aliyuncs.com/api/v1"


def instrumental(prompt: str, seconds: int) -> Data:
    """文生音乐只发编曲描述，保留默认生成标识。"""
    return {"model": MUSIC, "input": {
        "prompt": f"为短片创作全新的纯器乐背景音乐，约 {seconds} 秒。{prompt}。纯音乐，无演唱、对白、歌词或旁白，结尾自然收束。"
    }}


def scene(prompt: str) -> Data:
    """场景音效始终先试听，不传原录音或参考音乐。"""
    return {"model": EFFECT, "input": {"text_prompt": f"单独的短音效。{prompt}。不要音乐、对白或解说。",
                                        "format": "wav", "sample_rate": 48000, "channels": 2}}


def convert(src: Path, dest: Path, *args: str) -> None:
    """禁止下载媒体引用网络资源，只解码受控时长，失败不产生可见文件。"""
    subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-n", "-protocol_whitelist", "file",
                    "-threads", "2", "-i", str(src), "-map_metadata", "-1", "-vn", *args, str(dest)],
                   check=True, timeout=90, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)


def normalize_music(raw: Path, target: Path) -> Data:
    """归一化为和授权上传相同的独立音轨格式。"""
    with av.open(str(raw), options={"protocol_whitelist": "file"}) as media:
        if media.streams.video or len(media.streams.audio) != 1 or not 1_000_000 <= (media.duration or 0) <= 601_000_000:
            raise ValueError("无效的配乐")
    convert(raw, target, "-t", "600", "-map", "0:a:0", "-ar", "48000", "-ac", "2", "-c:a", "aac",
            "-b:a", "160k", "-movflags", "+faststart")
    with av.open(str(target), format="mp4", options={"protocol_whitelist": "file"}) as track:
        next(track.decode(audio=0))
        duration = round(track.duration / 1000)
        if not 1000 <= duration <= 600000:
            raise ValueError("配乐时长超出范围")
        return {"durationMs": duration}


def lines_from(output: Data, duration: int) -> list[Data]:
    """保留原始识别时间，按停顿与标点拆分，禁止字稿错配到别的时间范围。"""
    lines: list[Data] = []
    sentence = output["sentence"]
    words = sentence.get("words") or [sentence]
    text = ""
    start = end = 0

    def append() -> None:
        nonlocal text
        if text.strip() and end > start:
            if len(lines) >= 500 or len(text) > 500:
                raise ValueError("转写过长")
            lines.append({"id": f"speech-{len(lines)+1}", "text": text.strip(), "startMs": start, "endMs": end})
        text = ""

    for word in words:
        at = int(word["begin_time"])
        if at > end + 500 or len(text) >= 40:
            append()
        if not text:
            start = max(end, at)
        text += word["text"] + (word.get("punctuation") or "")
        end = min(duration, int(word["end_time"]))
        if text.endswith(("。", "！", "？", "!", "?")):
            append()
    append()
    return lines


async def transcribe(client: httpx.AsyncClient, api: str, key: str, path: Path, duration: int, dest: Path) -> Data:
    """仅上传确认版本中的单声道音频，短文件直接用 Data URI，不依赖对象存储。"""
    if not 1 <= duration <= 300000:
        raise ValueError("仅支持五分钟以内的口播")
    audio = dest / "speech.wav"
    try:
        await asyncio.to_thread(convert, path, audio, "-t", str(duration / 1000), "-ac", "1", "-ar", "16000")
        data = "data:audio/wav;base64," + base64.b64encode(audio.read_bytes()).decode("ascii")
        content = [{"type": "input_audio", "input_audio": {"data": data}}]
        response = await client.post(api + "/services/aigc/multimodal-generation/generation",
            headers={"Authorization": f"Bearer {key}", "X-DashScope-SSE": "disable"},
            json={"model": ASR, "input": {"messages": [{"role": "user", "content": content}]},
                  "parameters": {"format": "wav", "sample_rate": "16000"}})
        result = response.raise_for_status().json()
        lines = lines_from(result["output"], duration)
        return {"transcript": lines, "reply": f"云端识别了 {len(lines)} 句口播，可按句校对或剪辑。"}
    finally:
        audio.unlink(missing_ok=True)


def extract_speech(stems: Path, dest: Path, info: Data) -> None:
    """只混合明确指向说话人的声道，拒绝背景轨、未分离与任何未知映射。"""
    if info.get("separated") is not True:
        raise ValueError("未分离出人声")
    # 多声道 PCM 通常为 WAVE_FORMAT_EXTENSIBLE，Python 3.11 的 wave 无法读取。
    with av.open(str(stems), format="wav", options={"protocol_whitelist": "file"}) as source:
        size = len(source.streams.audio[0].layout.channels)
        if len(source.streams) != 1 or not 0 < (source.duration or 0) <= 301_000_000 or size > 32:
            raise ValueError("音轨超限")
    assigned = {v["stem"] for k, v in info["assignment"].items() if k.startswith("SPK_")}
    if not assigned or info.get("noise_stem") in assigned or any(type(v) is not int or not 0 <= v < size for v in assigned):
        raise ValueError("人声映射无效")
    pan = "pan=mono|c0=" + "+".join(f"c{index}" for index in sorted(assigned))
    convert(stems, dest, "-t", "300", "-af", pan + ",alimiter=level=false:latency=1", "-ar", "48000")


def staging(key: str, source: Path | None = None, begin: int = 0, stop: int = 0) -> str:
    """分离只发送获准区间的单声道文件，保留原先的回收入口。"""
    if source is None:
        return temporary_object(key, "wav")
    with tempfile.TemporaryDirectory() as temp:
        audio = Path(temp) / "speech.wav"
        convert(source, audio, "-ss", str(begin/1000), "-t", str((stop-begin)/1000), "-ac", "1", "-ar", "24000")
        return temporary_object(key, "wav", audio)


def temporary_object(key: str, suffix: str, file: Path | None = None) -> str:
    """使用同一个私有中转桶传递受限的音视频片段，按回执 ID 删除，凭据只在执行进程读取。"""
    import os
    import oss2

    bucket_name = os.environ["C1_AUDIO_OSS_BUCKET"]
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]{1,61}[a-z0-9]", bucket_name):
        raise ValueError("临时存储配置无效")
    auth = oss2.Auth(os.environ["C1_AUDIO_OSS_ID"], os.environ["C1_AUDIO_OSS_SECRET"])
    bucket = oss2.Bucket(auth, "https://oss-cn-beijing.aliyuncs.com", bucket_name, connect_timeout=15)
    if suffix not in ("wav", "mp4"):
        raise ValueError("临时对象类型无效")
    object_name = f"c1-temporary/{key}.{suffix}"
    if file is None:
        bucket.delete_object(object_name)
        return ""
    bucket.put_object_from_file(object_name, str(file), headers={"x-oss-object-acl": "private"})
    return bucket.sign_url("GET", object_name, 3600)


async def foreground(client: httpx.AsyncClient, url: str, target: Path, download: Callable) -> None:
    """原链接仅在本次运行使用。临时文件随本机工作区销毁，不保留原曲。"""

    with tempfile.TemporaryDirectory() as folder:
        info, stems = Path(folder) / "response.json", Path(folder) / "tracks.wav"
        await download(client, url, info)
        if info.stat().st_size > 2 * 1024 * 1024:
            raise ValueError("分离结果异常")
        channels = json.loads(info.read_bytes())["transcripts"]
        details = json.loads(channels[0]["text"])
        if details.get("separated") is not True:
            raise ValueError("云端未能分离讲话")
        await download(client, details["stems_wav"], stems)
        await asyncio.to_thread(extract_speech, stems, target, details)
