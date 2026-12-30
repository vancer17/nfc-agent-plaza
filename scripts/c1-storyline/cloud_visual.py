"""C1 百炼视觉素材。生成进程只能发送批准的单张参考图或静音片段，声音留在本机合成。"""

from __future__ import annotations

import base64
from io import BytesIO
from pathlib import Path
import subprocess
import tempfile
from typing import Any

import av
from PIL import Image, ImageOps

from cloud_audio import temporary_object

QWEN_IMAGE = "qwen-image-3.5"
VIDEO_EDIT = "wan2.7-videoedit"
# 所有画幅的面积均不超过 1024²，只生成一张 1K 图。
IMAGE_SIZES = {"1:1": "1024*1024", "9:16": "720*1280", "16:9": "1280*720", "4:3": "1152*864", "3:4": "864*1152"}
Data = dict[str, Any]


def source_file(assets: list[Data], key: str) -> Path:
    """授权范围内必须恰好命中一个真实原件，不接受调用者提供的路径或链接。"""
    paths = [Path(a["path"]) for a in assets if a["id"] == key]
    if len(paths) != 1 or not paths[0].is_absolute() or paths[0].is_symlink() or not paths[0].is_file():
        raise ValueError("获准的原素材已失效")
    return paths[0]


def reference_image(path: Path) -> str:
    """只传第一张获准的静态图。按拍摄方向转正，移除元数据与定位信息。"""
    with Image.open(path, formats=["PNG", "JPEG", "WEBP"]) as image:
        if getattr(image, "is_animated", False) or image.width * image.height > 4096 * 4096 or max(image.size) > 10 * min(image.size):
            raise ValueError("参考图尺寸或格式不适用")
        image.thumbnail((1024, 1024))
        rgba = ImageOps.exif_transpose(image).convert("RGBA")
        # 不把透明区域里用户看不见的 RGB 像素发送给模型。
        rgb = Image.new("RGB", rgba.size, "white")
        rgb.paste(rgba, mask=rgba.getchannel("A"))
        with BytesIO() as buf:
            rgb.save(buf, "JPEG", quality=95)
            if buf.tell() > 10_000_000:
                raise ValueError("参考图过大")
            return "data:image/jpeg;base64," + base64.b64encode(buf.getvalue()).decode("ascii")


def image_payload(spec: Data, kind: str, assets: list[Data]) -> Data:
    """通过异步千问图像接口生成单张候选。原生透明输出与持续编辑参数互斥。"""
    text = spec["prompt"]
    content = []
    params: Data = {"n": 1, "size": IMAGE_SIZES[spec["aspect"]], "watermark": True, "prompt_extend": False}
    if spec.get("source"):
        content.append({"image": reference_image(source_file(assets, spec["source"]))})
    if kind == "decoration":
        params["force_rgba"] = True
        text = "只绘制一个装饰贴纸，主体外背景透明。" + text
    elif content:
        params["consistent_edit"] = True
        text = "只按要求改图，保持商品、店名、包装、价格等真实细节。" + text
    else:
        text = "绘制概念插图。" + text
    content.append({"text": text + "。不得虚构真实门店、顾客、商品或服务效果。"})
    return {"model": QWEN_IMAGE, "input": {"messages": [{"role": "user", "content": content}]}, "parameters": params}


def image_result(raw: Path, target: Path, kind: str) -> Data:
    """保留原始透明度与生成标识，不对原生 RGBA 再做白底抠图。"""
    with Image.open(raw, formats=["PNG"]) as image:
        if getattr(image, "is_animated", False) or image.width * image.height > 2048 * 2048:
            raise ValueError("生成图片尺寸异常")
        image.load()
        if kind == "decoration":
            if image.mode != "RGBA":
                raise ValueError("贴纸没有透明通道")
            low, high = image.getchannel("A").getextrema()
            if low == 255 or not high:
                raise ValueError("贴纸未保留主体或透明背景")
        size = {"width": image.width, "height": image.height}
    raw.replace(target)
    return size


def video_payload(spec: Data, asset_id: str, source: Path) -> Data:
    """仅把审批区间解码、重编码为静音代理。禁用流复制，避免关键帧越过授权起点。"""
    start, stop = spec["startMs"], spec["stopMs"]
    length = stop - start
    if not 2000 <= length <= 10000:
        raise ValueError("仅支持 2 至 10 秒镜头")
    with av.open(str(source), options={"protocol_whitelist": "file"}) as movie:
        video = movie.streams.video[0]
        seconds = float(video.duration * video.time_base) if video.duration else (movie.duration or 0) / av.time_base
        if start < 0 or stop > round(seconds * 1000) or max(video.width, video.height) > 8 * min(video.width, video.height):
            raise ValueError("原视频区间或比例不符合要求")
        edge = min(1920, max(1280, round(240 * max(video.width, video.height) / min(video.width, video.height))))
    with tempfile.TemporaryDirectory() as work:
        clip = Path(work) / "selection.mp4"
        # 裁掉起止范围外的视频帧后再变帧率，末端不足一帧以选区内末帧延展。
        filters = (f"trim=end={length / 1000},setpts=PTS-STARTPTS,"
                   f"scale={edge}:{edge}:force_original_aspect_ratio=decrease:force_divisible_by=2,"
                   "fps=25,tpad=stop_mode=clone:stop_duration=0.1")
        subprocess.run([
            "ffmpeg", "-nostdin", "-n", "-loglevel", "error", "-protocol_whitelist", "file",
            "-threads", "2", "-ss", str(start / 1000), "-i", str(source), "-map", "0:v:0",
            "-an", "-sn", "-dn", "-map_chapters", "-1", "-map_metadata", "-1", "-vf", filters,
            "-frames:v", str((length + 39) // 40), "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-threads", "2", "-preset", "veryfast", "-crf", "19", "-maxrate", "8M", "-bufsize", "16M",
            str(clip),
        ], timeout=90, check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        with av.open(str(clip)) as movie:
            video = movie.streams.video[0]
            if (len(movie.streams) != 1 or min(video.width, video.height) < 240 or
                    clip.stat().st_size > 100_000_000 or video.frames != (length + 39) // 40):
                raise ValueError("无法安全截取选区画面")
        url = temporary_object(asset_id, "mp4", clip)
    return {"model": VIDEO_EDIT, "input": {
        "prompt": spec["prompt"] + "。只调整指定的画面效果，保持真实商品、店名、包装和价格，不虚构顾客、门店或服务效果。",
        "media": [{"type": "video", "url": url}],
    }, "parameters": {"resolution": "720P", "audio_setting": "origin", "watermark": True, "prompt_extend": False}}


def restore_video_audio(raw: Path, target: Path, source: Path, spec: Data) -> Data:
    """只取云端画面，在本机补回同一授权区间的原声。拒绝明显时长漂移或错配的结果。"""
    length = spec["stopMs"] - spec["startMs"]
    with av.open(str(raw), format="mp4", options={"protocol_whitelist": "file"}) as movie:
        video = movie.streams.video[0]
        if (len(movie.streams.video) != 1 or video.codec_context.name != "h264" or
                not video.duration or abs(round(video.duration * video.time_base * 1000) - length) > 100 or
                not 240 <= min(video.width, video.height) or max(video.width, video.height) > 4096):
            raise ValueError("改画视频规格或时长不匹配")
        next(movie.decode(video=0))
    with av.open(str(source), options={"protocol_whitelist": "file"}) as original:
        sound = bool(original.streams.audio)
    subprocess.run([
        "ffmpeg", "-nostdin", "-n", "-loglevel", "error", "-protocol_whitelist", "file", "-f", "mov",
        "-i", str(raw), "-protocol_whitelist", "file", "-ss", str(spec["startMs"] / 1000), "-i", str(source),
        "-map", "0:v:0", "-map", "1:a:0?", "-map_chapters", "-1", "-map_metadata", "-1",
        "-c:v", "copy", "-c:a", "aac", "-ac", "2", "-ar", "48000", "-t", str(length / 1000), str(target),
    ], check=True, timeout=90, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    with av.open(str(target)) as result:
        video = result.streams.video[0]
        duration = round(result.duration / 1000)
        if abs(duration - length) > 100 or bool(result.streams.audio) != sound:
            raise ValueError("无法保留原声或选区时长")
        return {"durationMs": duration, "width": video.width, "height": video.height}
