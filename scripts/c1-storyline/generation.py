"""C1 生成适配。MCP 只负责报价，受信任的运行入口单独执行一次已获授权的生成。
固定的是百炼北京站的模型和价格，接口、费率与授权边界见 docs/c1-generation.md。
"""

from __future__ import annotations

import asyncio
from contextlib import aclosing
from pathlib import Path
import json
import re
import sys
import os
from cloud_audio import MUSIC, EFFECT, CAPTIONER, endpoint, instrumental, scene, normalize_music, extract_speech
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
from cloud_visual import QWEN_IMAGE, VIDEO_EDIT, image_payload, image_result, source_file, video_payload, restore_video_audio

Data = dict[str, Any]
API = "https://dashscope.aliyuncs.com/api/v1"
IMAGE = "wan2.6-t2i"
VIDEO = "wan2.2-kf2v-flash"
SPEECH = "qwen3-tts-flash"
NAMES = {"illustration": "AI 插图", "decoration": "AI 装饰贴纸", "transition": "AI 过渡镜头", "voice": "AI 配音",
         "music": "原创配乐", "effect": "场景音效"}
VOICES = {"Cherry": "亲切女声", "Serena": "温柔女声", "Ethan": "阳光男声", "Ryan": "活力男声"}
# 使用 16 的倍数，所有画幅均满足万相 2.6 的像素总数限制。
SIZES = {"9:16": "1008*1792", "16:9": "1792*1008", "1:1": "1280*1280", "4:3": "1536*1152", "3:4": "1152*1536"}


class MediaRequest(BaseModel):
    """公开参数不接受模型、密钥、费用、路径、下载地址或授权信息。"""

    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    kind: Literal["illustration", "decoration", "transition", "voice", "music", "effect"]
    previewOnly: bool = Field(default=False, description="只提供候选供试听或预览，不制作成片")
    seconds: int | None = Field(default=None, ge=10, le=600, description="原创纯音乐期望秒数，按实际成片时长填写")
    rgba: bool = Field(default=False, description="仅在 rgba 可用时为插图或透明贴纸启用。参考图可填 source。")
    source: str | None = Field(default=None, min_length=1, max_length=180,
                              description="参考改图填图片别名，分离讲话或视频改画填原片别名及 startMs、stopMs。")
    startMs: int = Field(default=0, ge=0)
    stopMs: int | None = Field(default=None, ge=1)
    prompt: str = Field(min_length=1, max_length=600, description="完整口播稿或画面风格描述，不得编造门店事实")
    voice: Literal["Cherry", "Serena", "Ethan", "Ryan"] | None = Field(
        default=None, description="仅配音可选，依次为亲切女声、温柔女声、阳光男声、活力男声")
    aspect: Literal["9:16", "16:9", "1:1", "4:3", "3:4"] | None = Field(default=None, description="插图画幅")
    before: str | None = Field(default=None, description="过渡前一段素材别名，例如 m1.mp4")
    after: str | None = Field(default=None, description="过渡后一段素材别名，例如 m2.mp4")
    beforeEndMs: int | None = Field(default=None, gt=0, description="前一段原片的结束毫秒，默认整片结尾")
    afterStartMs: int | None = Field(default=None, ge=0, description="后一段原片的起始毫秒，默认原片开头")


def available_generation(job: Data, has_media: bool) -> list[str]:
    """报价工具注册、模型可见清单与执行权限共用同一份本轮范围。"""
    if any(job.get(mode) for mode in ("publish", "readOnly", "variant", "approved")):
        return []
    defaults = ["illustration", "decoration", "transition", "voice"] if has_media else []
    known = set(NAMES) | {"rgba", "videoedit", "separation"} if has_media else {"music"}
    return [kind for kind in job.get("capabilities", defaults) if kind in known]


def media_capability(args: Data) -> str:
    """从工具的用途和源类型确定所需权限，不能用普通转场额度代替发送完整片段的授权。"""
    kind = args["kind"]
    if args.get("rgba") or (args.get("source") and kind in ("illustration", "decoration")):
        if kind not in ("illustration", "decoration"):
            raise ValueError("透明输出只适用于图片")
        return "rgba"
    if args.get("source"):
        if kind == "transition":
            return "videoedit"
        if kind == "effect":
            return "separation"
        raise ValueError("该用途不接收参考素材")
    return kind


def quote(request: MediaRequest, names: dict[str, str] | None = None) -> Data:
    """固定单次生成数量，配音按最贵的双字符口径向上取整到分。"""
    kind = request.kind
    spec: Data = {"prompt": request.prompt}
    label = NAMES[kind]
    capability = media_capability(request.model_dump())
    if capability == "rgba":
        aspect = "1:1" if kind == "decoration" else request.aspect or "9:16"
        spec.update(model=QWEN_IMAGE, aspect=aspect, rgba=True)
        label = "透明贴纸" if kind == "decoration" else ("参考图改画" if request.source else "AI 插图")
        detail = f"1K，{aspect}，1 张"
        cost = 8
        if request.source:
            spec["source"] = request.source
            name = (names or {}).get(request.source, request.source)
            detail += f"，向百炼发送参考图《{name}》，可能重绘细节"
            cost += 5
        else:
            detail += "，仅发送文字"
    elif capability == "videoedit":
        if (not request.stopMs or not 2000 <= request.stopMs - request.startMs <= 10000
                or request.before or request.after or request.beforeEndMs or request.afterStartMs is not None):
            raise ValueError("视频改画仅支持指定一个 2–10 秒的原片区间")
        spec.update(model=VIDEO_EDIT, source=request.source, startMs=request.startMs, stopMs=request.stopMs)
        name = (names or {}).get(request.source, request.source)
        label = "AI 镜头改画"
        detail = (f"720P，向百炼临时发送《{name}》第 {request.startMs/1000:g}–{request.stopMs/1000:g} 秒"
                  "的静音画面，原声本地保留，输入与输出均计费")
        cost = 120 * ((request.stopMs - request.startMs + 999) // 1000)
    elif kind == "voice":
        voice = request.voice or "Cherry"
        spec.update(model=SPEECH, voice=voice)
        detail = VOICES[voice] + "，将朗读下列文字"
        cost = (len(request.prompt) * 2 * 80 + 9999) // 10000
    elif kind == "music":
        spec.update(model=MUSIC, seconds=request.seconds or 15)
        detail = f"1 首纯音乐，约 {spec['seconds']} 秒，仅发送文字，结尾可能有 AI 生成提示"
        cost = 20
    elif kind == "effect":
        if request.source:
            if not request.stopMs or not 0 < request.stopMs - request.startMs <= 300000:
                raise ValueError("请选择不超过 5 分钟的音频范围")
            spec.update(model=CAPTIONER, source=request.source, startMs=request.startMs, stopMs=request.stopMs)
            name = (names or {}).get(request.source, request.source)
            detail = f"分离讲话，向百炼临时发送《{name}》第 {request.startMs/1000:g}–{request.stopMs/1000:g} 秒的单声道音频，可能损失现场声"
            cost = 0
        else:
            spec.update(model=EFFECT)
            detail = "1 条，仅发送文字，可能含人声"
            cost = 0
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
    if request.previewOnly or kind == "effect" or request.source:
        spec["previewOnly"] = True
        detail += "，先预览"
    return {"kind": kind, "description": f"{label}（{detail}） · {request.prompt}",
            "costFen": cost, "currency": "CNY", "spec": spec}


@NODE_REGISTRY.register()
class ProposalNode(BaseNode):
    """只核验素材和提出方案，无生成权限。"""

    meta = NodeMeta(
        name="propose_media", node_id="propose_media", node_kind="propose_media",
        description=(
            "一次为一项付费生成报价，随后结束本轮。可选 AI 插图 illustration、装饰贴纸 decoration、"
            "生成式过渡镜头 transition、配音 voice（只朗读文稿）、原创纯音乐 music、音效 effect。"
            "rgba 可用时，插图或贴纸可设 rgba=true，用一张图改画时填 source。"
            "videoedit 可用时，镜头改画用 transition 加 source、startMs 和 stopMs，限定原片 2–10 秒。"
            "separation 提取讲话用 effect 加 source 和精确区间，可能损伤现场声音。"
            "以本轮可报价清单为准。music 只写原创风格与乐器，不传门店信息、歌词或参考曲。"
            "先试听或只要候选时用 previewOnly。普通转场和动效无需生成。"
            "不得虚构门店、商品、顾客、服务效果或未提供的经营信息。"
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
        if request.source:
            files = {Path(item["path"]).name: item for item in inputs["load_media"]["media"]}
            file = files.get(request.source)
            if request.kind in ("decoration", "illustration"):
                if not file or file["media_type"] != "image" or request.startMs or request.stopMs is not None:
                    raise ValueError("改图需要一张已授权的静态图片")
            elif (request.kind not in ("effect", "transition") or not file or file["media_type"] != "video"
                    or not request.stopMs or request.stopMs > file["metadata"]["duration"]):
                raise ValueError("请核对选中的视频与区间")
        elif request.kind == "transition":
            files = {Path(item["path"]).name: item for item in inputs["load_media"]["media"]}
            for alias, at in ((request.before, (request.beforeEndMs or 1) - 1),
                              (request.after, request.afterStartMs or 0)):
                if alias not in files:
                    raise ValueError("请使用已选素材对应的别名")
                file = files[alias]
                if file["media_type"] == "video" and at >= file["metadata"]["duration"]:
                    raise ValueError("请使用已选素材对应的别名和真实取样范围")
        proposal = quote(request)
        amount = f"{proposal['costFen']} 分" if proposal["costFen"] else "按使用量计费"
        node_state.node_summary.info_for_llm(f"已报价，{amount}。尚未生成或扣款，请结束本轮并等待系统处理。")
        return {"proposal": proposal}


def proposal_for(result: Data, sources: Data, selected: list[str] | None = None) -> Data:
    """将瞬时的媒体别名绑定到已授权的持久素材标识，避免重排后使用别的素材。"""
    proposal = result["proposal"]
    if proposal["kind"] == "transition" or proposal["spec"].get("source"):
        spec = proposal["spec"].copy()
        names = {}
        for name in (("source",) if spec.get("source") else ("before", "after")):
            asset = sources[spec[name]]
            if selected and asset["id"] not in selected:
                raise ValueError("仅可使用本轮选定的素材")
            spec[name] = asset["id"]
            names[asset["id"]] = asset["name"][:120]
        spec.pop("model")
        return quote(MediaRequest(kind=proposal["kind"], **spec), names)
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
    if request.kind == "music":
        return instrumental(request.prompt, request.seconds or 15)
    if request.kind == "effect" and not request.source:
        return scene(request.prompt)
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
                       output: Data | None = None, *, defer: bool = False) -> str | None:
    """恢复时立即核对原任务，轮询和下载失败都不会重新发起生成。"""
    while output is None or output["task_status"] in {"PENDING", "RUNNING", "QUEUED"}:
        if defer and output is not None:
            return None
        if output is not None:
            await asyncio.sleep(5)
        poll = await client.get(f"{API}/tasks/{task}", headers={"Authorization": f"Bearer {key}"})
        output = poll.raise_for_status().json()["output"]
        record_video_status(directory, task, output, initial=False)
    if output["task_status"] != "SUCCEEDED":
        raise ValueError("过渡镜头生成失败")
    return output["video_url"]


async def request_once(client: httpx.AsyncClient, key: str, body: Data, directory: Path, *, defer: bool = False) -> str | None:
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
    return await video_result(client, key, task, directory, output, defer=defer)


# 只信任已核实的结果桶。其他 OSS 用户也可以注册带 dashscope 前缀的桶。
RESULT_HOSTS = frozenset({
    "dashscope-result-bj.oss-cn-beijing.aliyuncs.com",  # 北京站配音、图片和视频
    "dashscope-a717.oss-accelerate.aliyuncs.com",  # HappyShrimp 配乐
})
MAX_DOWNLOAD_BYTES = 64 * 1024 * 1024


class TemporaryDownloadError(ValueError):
    """仅网络中断、上游限流或暂时不可用允许自动重查，错误不包含签名地址。"""


def result_url(url: str) -> httpx.URL:
    """解析百炼回执，先校验原始主机以拒绝会被客户端归一化的端口和空凭据，再将旧配音地址升级为 HTTPS。"""
    match = re.match(r"https?://([a-z0-9.-]+)/[^/?]", url, re.ASCII | re.I) if isinstance(url, str) else None
    if (not match or match[1].lower() not in RESULT_HOSTS or
            re.search(r"[\x00-\x20\x7f\\#]|%0[ad]", url, re.I)):
        raise ValueError("无效的生成结果地址")
    try:
        return httpx.URL(url).copy_with(scheme="https")
    except httpx.InvalidURL:
        raise ValueError("无效的生成结果地址") from None


async def download(client: httpx.AsyncClient, url: str, dest: Path) -> None:
    """只取回完整的单个结果文件。独立请求不继承计费凭证和 Cookie，不跟随跳转，不在错误中暴露签名。"""
    request = httpx.Request("GET", result_url(url), headers={"Accept-Encoding": "identity"})
    try:
        async with aclosing(await client.send(request, auth=None, stream=True, follow_redirects=False)) as response:
            if response.status_code in (408, 429) or 500 <= response.status_code < 600:
                raise TemporaryDownloadError("生成结果暂时无法下载")
            if response.status_code != 200 or response.headers.get("content-encoding", "identity").lower() != "identity":
                raise ValueError("生成结果下载失败")
            length = response.headers.get("content-length")
            if length is not None and (not length.isdecimal() or not 0 < int(length) <= MAX_DOWNLOAD_BYTES):
                raise ValueError("生成素材大小异常")
            with dest.open("xb") as file:
                try:
                    async for data in response.aiter_bytes():
                        if file.tell() + len(data) > MAX_DOWNLOAD_BYTES:
                            raise ValueError("生成素材过大")
                        file.write(data)
                    if not file.tell() or (length is not None and file.tell() != int(length)):
                        raise ValueError("生成素材不完整")
                except BaseException:
                    dest.unlink(missing_ok=True)
                    raise
    except httpx.TransportError:
        raise TemporaryDownloadError("生成结果下载中断") from None
    except (httpx.HTTPError, httpx.InvalidURL):
        raise ValueError("生成结果下载失败") from None


def inspect_result(path: Path, kind: str) -> Data:
    """核对类型、尺寸与实际时长，贴纸仅将与边缘连通的近白背景变透明。"""
    if kind in ("voice", "effect"):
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


async def generate_approved(job: Data, key: str, output: Path, cfg: Settings) -> Data | None:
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
    if approved["kind"] in ("music", "effect") or approved.get("spec", {}).get("model") in (QWEN_IMAGE, VIDEO_EDIT):
        return await cloud_result(job, key, output, endpoint(os.environ.get("C1_BAILIAN_WORKSPACE_ID", "")))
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
                url = await video_result(client, key, task, output, defer=bool(job.get("generateOnly")))
            else:
                url = await request_once(client, key, body, output, defer=bool(job.get("generateOnly")))
            if url is None:
                return None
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


async def cloud_result(job: Data, key: str, output: Path, api: str) -> Data | None:
    """每次执行只发起一次生成或一次查单。等待时释放主机锁，已接单后绝不改用新请求。"""
    from cloud_audio import staging, foreground, temporary_object

    approved = job["approved"]
    kind, asset_id = approved["kind"], approved["assetId"]
    model = approved["spec"]["model"]
    separated = model == CAPTIONER
    formats = {MUSIC: ("m4a", ("music",)), EFFECT: ("wav", ("effect",)), CAPTIONER: ("wav", ("effect",)),
               VIDEO_EDIT: ("mp4", ("transition",)), QWEN_IMAGE: ("png", ("illustration", "decoration"))}
    if model not in formats or kind not in formats[model][1]:
        raise ValueError("授权用途不匹配")
    suffix = formats[model][0]
    directory = output / "generated"
    directory.mkdir(mode=0o700, exist_ok=False)
    path = directory / f"{asset_id}.{suffix}"
    raw = directory / ".download"
    headers = {"Authorization": f"Bearer {key}"}
    task = checked_task_id(job["providerTaskId"]) if "providerTaskId" in job else None
    # 查单超时或回执无法校验时，云端仍可能在读取。只在终态或明确未接单后清理中转文件。
    pending = task is not None
    staged = pending
    spec = approved["spec"]
    assets = [a for a in job.get("assets", []) if not job.get("selectedAssetIds") or a["id"] in job["selectedAssetIds"]]
    if model == VIDEO_EDIT:
        original = source_file(assets, spec["source"])
    stage = "query" if task else "submit"
    trace: Data = {}
    try:
        async with asyncio.timeout(300), httpx.AsyncClient(timeout=180, trust_env=False, follow_redirects=False) as client:
            if task:
                if model == EFFECT:
                    raise ValueError("同步音效无可查询的任务")
                response = await client.get(f"{api}/tasks/{task}", headers=headers)
            else:
                request = approved_request(approved, assets)
                if model == QWEN_IMAGE:
                    body = await asyncio.to_thread(image_payload, spec, kind, assets)
                    route = "aigc/image-generation/generation"
                elif model == VIDEO_EDIT:
                    body = await asyncio.to_thread(video_payload, spec, asset_id, original)
                    staged = True
                    route = "aigc/video-generation/video-synthesis"
                elif separated:
                    source = next(Path(a["path"]) for a in assets if a["id"] == request.source)
                    url = await asyncio.to_thread(staging, asset_id, source, request.startMs, request.stopMs)
                    staged = True
                    body = {"model": CAPTIONER, "input": {"file_url": url},
                            "parameters": {"channel_id": [0], "captioner_enabled": True,
                                           "audio_separation_enabled": True, "audio_separation_max_spk": 3}}
                    route = "audio/asr/transcription"
                elif model == MUSIC:
                    body = instrumental(request.prompt, request.seconds or 15)
                    route = "aigc/music-generation/music-synthesis"
                else:
                    body, route = scene(request.prompt), "audio/tts/SpeechSynthesizer"
                if model != EFFECT:
                    headers["X-DashScope-Async"] = "enable"
                pending = staged
                response = await client.post(f"{api}/services/{route}", headers=headers, json=body)
                if 400 <= response.status_code < 500:
                    pending = False
            if stage == "query" and not response.is_success:
                response.raise_for_status()
            data = response.json()
            # 先保存任务号。非必需的计量字段或诊断文件异常不能丢失已接单的凭证。
            if response.is_success and model != EFFECT:
                result = data["output"]
                initial = task is None
                task = task or checked_task_id(result["task_id"])
                record_video_status(output, task, result, initial=initial)
                pending = result.get("task_status") not in ("SUCCEEDED", "FAILED", "CANCELED")
            trace = {"stage": stage, "status": response.status_code}
            if re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", str(data.get("request_id", ""))):
                trace["requestId"] = data["request_id"]
            if re.fullmatch(r"[a-zA-Z0-9_.-]{1,128}", str(data.get("code", ""))):
                trace["code"] = data["code"]
            usage = data["usage"] if isinstance(data.get("usage"), dict) else {}
            units = ("input_tokens", "output_tokens", "duration", "input_video_duration", "output_video_duration",
                     "input_image_count", "output_image_count", "image_count")
            trace["usage"] = {k: v for k, v in usage.items() if k in units and isinstance(v, (int, float))}
            save_json(output / (stage + ".json"), trace)
            response.raise_for_status()
            result = data["output"]
            if model != EFFECT:
                if result.get("task_status") in ("PENDING", "RUNNING", "QUEUED"):
                    return None
                if result.get("task_status") != "SUCCEEDED":
                    raise ValueError("任务未成功")
            stage = "download"
            if separated:
                await foreground(client, result["transcription_url"], raw, download)
            elif model == VIDEO_EDIT:
                await download(client, result["video_url"], raw)
            elif model == QWEN_IMAGE:
                [image] = [c["image"] for choice in result["choices"] for c in choice["message"]["content"] if "image" in c]
                await download(client, image, raw)
            else:
                await download(client, result["audio_url"] if model == MUSIC else result["audio"]["url"], raw)
            stage = "decode"
            if model == QWEN_IMAGE:
                meta = await asyncio.to_thread(image_result, raw, path, kind)
            elif model == VIDEO_EDIT:
                meta = await asyncio.to_thread(restore_video_audio, raw, path, original, spec)
            elif model == MUSIC:
                meta = await asyncio.to_thread(normalize_music, raw, path)
                raw.replace(directory / "original.mp3")
            else:
                meta = inspect_result(raw, kind)
                raw.replace(path)
            label = "AI 镜头改画" if model == VIDEO_EDIT else NAMES[kind]
            name = "提取的讲话" if separated else label + " · " + spec["prompt"][:22]
            return {"id": asset_id, "kind": kind, "name": f"{name}.{suffix}", **meta}
    except Exception as exc:
        failure = output / "failure.json"
        reason = {"stage": stage, "reason": type(exc).__name__}
        # 交回队列后只凭原任务号 GET。计数保存在原回执目录，进程重启不会重置次数。
        status = exc.response.status_code if isinstance(exc, httpx.HTTPStatusError) else 0
        temporary = isinstance(exc, (httpx.TransportError, TemporaryDownloadError, TimeoutError))
        if (task and job.get("generateOnly") and stage in ("query", "download")
                and (temporary or status in (408, 429) or 500 <= status < 600)):
            retries = json.loads(failure.read_text()).get("retries", 0) if failure.exists() else 0
            if retries < 2:
                save_json(failure, {**reason, "retries": retries + 1})
                return None
        save_json(failure, reason)
        raise RuntimeError("生成结果未交付") from None
    finally:
        raw.unlink(missing_ok=True)
        if (separated or model == VIDEO_EDIT) and staged and not pending:
            try:
                if separated:
                    await asyncio.to_thread(staging, asset_id)
                else:
                    await asyncio.to_thread(temporary_object, asset_id, "mp4")
            except Exception:
                print("cleanup_pending", file=sys.__stdout__, flush=True)
