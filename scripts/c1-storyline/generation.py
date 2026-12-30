"""C1 生成适配。MCP 只负责报价，受信任的运行入口单独执行一次已获授权的生成。
固定的是百炼北京站的模型和价格，接口、费率与授权边界见 docs/c1-generation.md。
"""

from __future__ import annotations

import asyncio
from pathlib import Path
import re
import sys
from typing import Any, Literal
import wave

import av
import httpx
from PIL import Image, ImageDraw, ImageOps
from pydantic import BaseModel, ConfigDict, Field
from open_storyline.config import Settings
from open_storyline.nodes.core_nodes.base_node import BaseNode, NodeMeta
from open_storyline.nodes.core_nodes.generate_ai_transition import GenerateAITransitionNode, encode_image_to_data_url
from open_storyline.nodes.node_state import NodeState
from open_storyline.utils.register import NODE_REGISTRY
from run import save_json

Data = dict[str, Any]
API = "https://dashscope.aliyuncs.com/api/v1"
IMAGE = "wan2.6-t2i"
VIDEO = "wan2.2-kf2v-flash"
SPEECH = "qwen3-tts-flash"
NAMES = {"illustration": "AI 插图", "decoration": "AI 装饰贴纸", "transition": "AI 过渡镜头", "voice": "AI 配音"}
VOICES = {"Cherry": "亲切女声", "Serena": "温柔女声", "Ethan": "阳光男声", "Ryan": "活力男声"}
# 使用 16 的倍数，所有画幅均满足万相 2.6 的像素总数限制。
SIZES = {"9:16": "1008*1792", "16:9": "1792*1008", "1:1": "1280*1280", "4:3": "1536*1152", "3:4": "1152*1536"}


class MediaRequest(BaseModel):
    """公开参数不接受模型、密钥、费用、路径、下载地址或授权信息。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    kind: Literal["illustration", "decoration", "transition", "voice"]
    prompt: str = Field(min_length=1, max_length=600, description="完整口播稿或画面风格描述，不得编造门店事实")
    voice: Literal["Cherry", "Serena", "Ethan", "Ryan"] | None = Field(
        default=None, description="仅配音可选，依次为亲切女声、温柔女声、阳光男声、活力男声")
    aspect: Literal["9:16", "16:9", "1:1", "4:3", "3:4"] | None = Field(default=None, description="插图画幅")
    before: str | None = Field(default=None, description="过渡前一段素材别名，例如 m1.mp4")
    after: str | None = Field(default=None, description="过渡后一段素材别名，例如 m2.mp4")
    beforeEndMs: int | None = Field(default=None, gt=0, description="前一段原片的结束毫秒，默认整片结尾")
    afterStartMs: int | None = Field(default=None, ge=0, description="后一段原片的起始毫秒，默认原片开头")


def quote(request: MediaRequest, names: dict[str, str] | None = None) -> Data:
    """固定单次生成数量，配音按最贵的双字符口径向上取整到分。"""
    kind = request.kind
    spec: Data = {"prompt": request.prompt}
    if kind == "voice":
        voice = request.voice or "Cherry"
        spec.update(model=SPEECH, voice=voice)
        detail = VOICES[voice] + "，将朗读下列文字"
        cost = (len(request.prompt) * 2 * 80 + 9999) // 10000
    elif kind == "transition":
        if not request.before or not request.after:
            raise ValueError("需明确连接哪两段素材")
        spec.update(model=VIDEO, before=request.before, after=request.after,
                    beforeEndMs=request.beforeEndMs, afterStartMs=request.afterStartMs or 0)
        before = (names or {}).get(request.before, request.before)
        after = (names or {}).get(request.after, request.after)
        detail = f"720P，5 秒，向百炼发送《{before}》与《{after}》的衔接帧"
        cost = 5 * 20
    else:
        aspect = "1:1" if kind == "decoration" else request.aspect or "9:16"
        spec.update(model=IMAGE, aspect=aspect)
        detail = f"{aspect}，1 张"
        cost = 20
    return {"kind": kind, "description": f"{NAMES[kind]}（{detail}） · {request.prompt}",
            "costFen": cost, "currency": "CNY", "spec": spec}


@NODE_REGISTRY.register()
class ProposalNode(BaseNode):
    """只核验素材和提出方案，无生成权限。"""

    meta = NodeMeta(
        name="propose_media", node_id="propose_media", node_kind="propose_media",
        description=(
            "一次为一项付费生成报价，随后结束本轮。可选 AI 插图 illustration、装饰贴纸 decoration、"
            "生成式过渡镜头 transition、配音 voice（只朗读文稿，不能作曲）。只用于确实需要生成的新素材，普通转场和动效请用"
            " revise_timeline。不得虚构门店、商品、顾客、服务效果或未提供的经营信息。"
        ),
        require_prior_kind=["load_media"], default_require_prior_kind=["load_media"],
    )
    input_schema = MediaRequest

    async def default_process(self, node_state: NodeState, inputs: Data) -> Data:
        """自动补齐依赖时不创建提议。"""
        raise ValueError("请明确生成目标")

    async def process(self, node_state: NodeState, inputs: Data) -> Data:
        """只使用已加载的本轮素材，镜头衔接点必须在相应素材范围内。"""
        request = MediaRequest.model_validate({k: inputs[k] for k in MediaRequest.model_fields if k in inputs})
        if request.kind == "transition":
            files = {Path(item["path"]).name: item for item in inputs["load_media"]["media"]}
            for alias, at in ((request.before, (request.beforeEndMs or 1) - 1),
                              (request.after, request.afterStartMs or 0)):
                if alias not in files:
                    raise ValueError("请使用已选素材对应的别名")
                file = files[alias]
                if file["media_type"] == "video" and at >= file["metadata"]["duration"]:
                    raise ValueError("请使用已选素材对应的别名和真实取样范围")
        proposal = quote(request)
        node_state.node_summary.info_for_llm(
            f"已报价 {proposal['costFen']} 分。尚未生成或扣款，请结束本轮并等待系统处理。")
        return {"proposal": proposal}


def proposal_for(result: Data, sources: Data, selected: list[str] | None = None) -> Data:
    """将瞬时的媒体别名绑定到已授权的持久素材标识，避免重排后使用别的素材。"""
    proposal = result["proposal"]
    if proposal["kind"] == "transition":
        spec = proposal["spec"].copy()
        names = {}
        for name in ("before", "after"):
            asset = sources[spec[name]]
            if selected and asset["id"] not in selected:
                raise ValueError("请从本轮选定的素材中提取衔接帧")
            spec[name] = asset["id"]
            names[asset["id"]] = asset["name"][:120]
        spec.pop("model")
        return quote(MediaRequest(kind="transition", **spec), names)
    return proposal


def approved_request(approved: Data, assets: list[Data]) -> MediaRequest:
    """复算报价，拒绝被改价、换模型、字段不一致的旧授权。"""
    spec = approved["spec"]
    request = MediaRequest.model_validate({"kind": approved["kind"], **{k: v for k, v in spec.items() if k != "model"}})
    names = {a["id"]: a["name"][:120] for a in assets}
    if any(approved.get(k) != value for k, value in quote(request, names).items()):
        raise ValueError("生成报价已变化，需重新确认")
    return request


def frame(path: Path, at_ms: int | None) -> Image.Image:
    """从已验证的原素材取一帧，避免上游把整部视频的所有解码帧装入内存。"""
    if not path.is_absolute() or path.is_symlink() or not path.is_file():
        raise ValueError("源素材已失效")
    if path.suffix.lower() in GenerateAITransitionNode.IMAGE_EXTS:
        with Image.open(path) as image:
            return ImageOps.exif_transpose(image).convert("RGB")
    with av.open(str(path), options={"protocol_whitelist": "file"}) as source:
        video = source.streams.video[0]
        start = video.start_time or 0
        length = float(video.duration * video.time_base) if video.duration else source.duration / av.time_base
        at = max(0, length - .001) if at_ms is None else at_ms / 1000
        if at >= length:
            raise ValueError("衔接点超出素材")
        pts = start + int(at / video.time_base)
        source.seek(pts, stream=video)
        selected = None
        for item in source.decode(video=0):
            if item.pts > pts and selected is not None:
                break
            selected = item
        if selected is None:
            raise ValueError("不能提取衔接帧")
        return selected.to_image()


def generation_payload(request: MediaRequest, assets: list[Data], cfg: Settings) -> Data:
    """固定模型和计费参数，视频复用 FireRed 首尾帧对齐与编码方法。"""
    if request.kind == "voice":
        return {"model": SPEECH, "input": {"text": request.prompt, "voice": request.voice, "language_type": "Auto"}}
    params: Data = {"watermark": True, "prompt_extend": False}
    if request.kind == "transition":
        files = {a["id"]: Path(a["path"]) for a in assets}
        if request.before not in files or request.after not in files or len(files) != len(assets):
            raise ValueError("授权素材不匹配")
        first = frame(files[request.before], request.beforeEndMs - 1 if request.beforeEndMs else None)
        last = frame(files[request.after], request.afterStartMs)
        if any(max(img.size) > 4 * min(img.size) for img in (first, last)):
            raise ValueError("衔接帧比例异常")
        scale = 1280 / max(first.size)
        first, last, _, _ = GenerateAITransitionNode(cfg)._preprocess_first_last_frame(
            first, last, round(first.width * scale), round(first.height * scale))
        return {"model": VIDEO, "input": {
            "first_frame_url": encode_image_to_data_url(first), "last_frame_url": encode_image_to_data_url(last),
            "prompt": f"仅使用光影、图形和运镜衔接已有画面。{request.prompt}。禁止新增商品、人物、门店场景或服务效果。",
            "negative_prompt": "虚构实拍，新增产品，顾客，促销文字，效果对比",
        }, "parameters": {**params, "duration": 5, "resolution": "720P"}}
    style = ("单个居中彩色装饰贴纸，深色边缘，四周留白，纯白背景。" if request.kind == "decoration"
             else "风格化概念插画。")
    text = f"{style}{request.prompt}。只作非写实美术表达，禁止虚构门店、商品、人物或服务效果。"
    return {"model": IMAGE, "input": {"messages": [{"role": "user", "content": [{"text": text}]}]},
            "parameters": {**params, "n": 1, "size": SIZES[request.aspect],
                           "negative_prompt": "实拍照片，真实店面，真实商品，品牌，营销承诺，人物肖像"}}


def checked_task_id(task: object) -> str:
    """只有合法的供应商任务编号能进入恢复记录和固定查询路径。"""
    if not isinstance(task, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", task):
        raise ValueError("生成任务标识异常")
    return task


def record_video_status(directory: Path, task: str, output: Data, *, initial: bool) -> None:
    """接单或明确失败时原子更新同一张回执，缺失编号及未知状态不能关闭原任务。"""
    if output.get("task_id", task) != task:
        raise ValueError("生成任务标识不匹配")
    status = output.get("task_status")
    if output.get("task_id") == task and status in ("FAILED", "CANCELED"):
        save_json(directory / "provider.json", {"taskId": task, "failure": status})
        print("provider_failure", file=sys.__stdout__, flush=True)
    elif initial:
        save_json(directory / "provider.json", {"taskId": task})
        print("provider_task", file=sys.__stdout__, flush=True)


async def video_result(client: httpx.AsyncClient, key: str, task: str, directory: Path,
                       output: Data | None = None) -> str:
    """恢复时立即核对原任务，轮询和下载失败都不会重新发起生成。"""
    while output is None or output["task_status"] in {"PENDING", "RUNNING"}:
        if output is not None:
            await asyncio.sleep(5)
        poll = await client.get(f"{API}/tasks/{task}", headers={"Authorization": f"Bearer {key}"})
        output = poll.raise_for_status().json()["output"]
        record_video_status(directory, task, output, initial=False)
    if output["task_status"] != "SUCCEEDED":
        raise ValueError("过渡镜头生成失败")
    return output["video_url"]


async def request_once(client: httpx.AsyncClient, key: str, body: Data, directory: Path) -> str:
    """仅发一次计费 POST。先持久化视频任务编号，通知父进程后才开始查询。"""
    video = body["model"] == VIDEO
    endpoint = "image2video/video-synthesis" if video else "multimodal-generation/generation"
    auth = {"Authorization": f"Bearer {key}"}
    headers = {**auth, "X-DashScope-Async": "enable"} if video else auth
    response = await client.post(f"{API}/services/aigc/{endpoint}", headers=headers, json=body)
    output = response.raise_for_status().json()["output"]
    if body["model"] == SPEECH:
        return output["audio"]["url"]
    if body["model"] == IMAGE:
        return output["choices"][0]["message"]["content"][0]["image"]
    task = checked_task_id(output["task_id"])
    record_video_status(directory, task, output, initial=True)
    return await video_result(client, key, task, directory, output)


async def download(client: httpx.AsyncClient, url: str, dest: Path) -> None:
    """只从百炼结果桶以 HTTPS 下载，不转发 API Key，不接收模型自选 URL。"""
    target = httpx.URL(url)
    if (target.scheme not in {"http", "https"} or target.port or target.userinfo or
            not re.fullmatch(r"dashscope-result-[a-z0-9-]+\.oss-cn-[a-z0-9-]+\.aliyuncs\.com", target.host)):
        raise ValueError("无效的生成结果地址")
    async with client.stream("GET", target.copy_with(scheme="https")) as response:
        response.raise_for_status()
        with dest.open("xb") as file:
            async for data in response.aiter_bytes():
                if file.tell() + len(data) > 64 * 1024 * 1024:
                    raise ValueError("生成素材过大")
                file.write(data)


def inspect_result(path: Path, kind: str) -> Data:
    """核对类型、尺寸与实际时长，贴纸仅将与边缘连通的近白背景变透明。"""
    if kind == "voice":
        with wave.open(str(path), "rb") as audio:
            duration = round(1000 * audio.getnframes() / audio.getframerate())
            if not 0 < duration <= 600_000:
                raise ValueError("配音时长无效")
            return {"durationMs": duration}
    if kind == "transition":
        with av.open(str(path), format="mp4", options={"protocol_whitelist": "file"}) as movie:
            track = movie.streams.video[0]
            if len(movie.streams) != 1 or track.codec_context.name != "h264" or not 4_500_000 <= movie.duration <= 5_500_000:
                raise ValueError("过渡镜头格式不符")
            first = next(movie.decode(video=0))
            return {"durationMs": round(movie.duration / 1000), "width": first.width, "height": first.height}
    with Image.open(path, formats=["PNG"]) as image:
        if image.width * image.height > 4096 * 4096 or image.is_animated:
            raise ValueError("生成图片格式不符")
        image.load()
        if kind == "decoration":
            sticker = image.convert("RGBA")
            mask = sticker.convert("L").point(lambda p: 255 if p > 242 else 0)
            bordered = ImageOps.expand(mask, border=1, fill=255)
            ImageDraw.floodfill(bordered, (0, 0), 127)
            alpha = bordered.crop((1, 1, image.width + 1, image.height + 1)).point(lambda p: 0 if p == 127 else 255)
            if not alpha.getbbox():
                raise ValueError("贴纸缺少主体")
            sticker.putalpha(alpha)
            sticker.save(path, format="PNG")
        return {"width": image.width, "height": image.height}


async def generate_approved(job: Data, key: str, output: Path, cfg: Settings) -> Data:
    """只能由受信任的入口在 Agent 启动前调用。一次授权只允许一个文件和一次生成请求。"""
    # 通用对话支持其他服务，禁止把第三方代理的凭证转交给百炼。
    provider = httpx.URL(cfg.llm.base_url)
    if provider.scheme != "https" or not re.fullmatch(
            r"(?:dashscope|[a-z0-9-]+\.cn-beijing\.maas)\.aliyuncs\.com", provider.host):
        raise ValueError("生成服务需要百炼北京站配置")
    approved = job["approved"]
    asset_id = approved["assetId"]
    if not key or not re.fullmatch(r"g-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}", asset_id):
        raise ValueError("生成配置无效")
    if "providerTaskId" in job:
        # 只查询服务端绑定的原任务。切换基础稿后可能已无原素材，空编号也不能降级为新下单。
        kind = approved["kind"]
        if kind != "transition":
            raise ValueError("仅过渡镜头可恢复供应商视频任务")
        task = checked_task_id(job["providerTaskId"])
    else:
        task = None
        selected = job.get("selectedAssetIds")
        assets = [item for item in job["assets"] if not selected or item["id"] in selected]
        request = approved_request(approved, assets)
        kind = request.kind
        body = generation_payload(request, assets, cfg)
    ext, mime = {"voice": ("wav", "audio/wav"), "transition": ("mp4", "video/mp4")}.get(kind, ("png", "image/png"))
    directory = output / "generated"
    directory.mkdir(mode=0o700, exist_ok=False)
    path = directory / f"{asset_id}.{ext}"
    temp = directory / ".download"
    try:
        async with asyncio.timeout(300), httpx.AsyncClient(timeout=120, trust_env=False, follow_redirects=False) as client:
            if task is not None:
                url = await video_result(client, key, task, output)
            else:
                url = await request_once(client, key, body, output)
            await download(client, url, temp)
        meta = inspect_result(temp, kind)
        temp.replace(path)
    except Exception:
        temp.unlink(missing_ok=True)
        raise RuntimeError("生成未能交付，可能已计费。请核对后再决定是否重新生成。") from None
    result = {"id": asset_id, "kind": kind, "name": f"{NAMES[kind]}.{ext}", **meta}
    asset = {**result, "path": str(path), "mimeType": mime}
    job.setdefault("generated", []).append(asset)
    if kind != "voice":
        job["assets"].append(asset)
    return result
