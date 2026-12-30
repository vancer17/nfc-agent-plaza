"""离线验证 C1 生成边界。支付和网络均不接入真实服务，使用合成静帧、静音 WAV 和本地测试视频。"""

from __future__ import annotations

import asyncio
from io import BytesIO
import json
from pathlib import Path
import subprocess
import sys
from typing import Any
import unittest
from unittest.mock import patch
from uuid import uuid4
import wave

import httpx
from PIL import Image, ImageDraw

sys.dont_write_bytecode = True
from run import stage_files, workspace

Data = dict[str, Any]
BUCKET = "dashscope-result-bj.oss-cn-beijing.aliyuncs.com"


def sample_voice() -> bytes:
    """构造一秒钟静音 WAV，覆盖正常的语音格式验收。"""
    data = BytesIO()
    with wave.open(data, "wb") as wav:
        wav.setparams((1, 2, 24000, 0, "NONE", ""))
        wav.writeframes(bytes(48000))
    return data.getvalue()


def sample_video() -> bytes:
    """生成与供应商约定同为五秒钟的无声 H.264 视频，首尾画面不同。"""
    path = Path.cwd() / "sample.mp4"
    subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=320x240:r=12",
                    "-t", "5", "-an", "-c:v", "libx264", str(path)], check=True, timeout=10)
    return path.read_bytes()


def sample_image() -> bytes:
    """构造白底贴纸，外部白色应透明、内部白色必须保留。"""
    image = Image.new("RGB", (80, 80), "white")
    ImageDraw.Draw(image).ellipse((10, 10, 70, 70), outline="black", width=5)
    data = BytesIO()
    image.save(data, "PNG")
    return data.getvalue()


class GenerationTests(unittest.TestCase):
    """在真实 FireRed 环境中触发 MCP 工具并完成本地交付。"""

    def test_proposal(self) -> None:
        """模型工具只能报价，不会调用付费接口，不能选择范围以外的帧。"""
        with workspace() as cfg:
            import studio
            from generation import proposal_for
            from langchain.tools import ToolRuntime
            from revisions import StudioStore

            sample_video()
            sources = stage_files({"assets": [
                {"id": "real-a", "name": "开场", "path": str(Path.cwd() / "sample.mp4")},
                {"id": "real-b", "name": "结束", "path": str(Path.cwd() / "sample.mp4")},
            ]}, Path.cwd())
            store = StudioStore(Path.cwd() / "cache-test", studio.SESSION, {}, sources)

            async def exercise() -> Data:
                """通过真正的 MCP 套接字确认权限与别名交接。"""
                async with studio.private_server(cfg):
                    _, context = await studio.connect(cfg, store)
                    for name, args in (("load_media", {}), ("propose_media", {
                        "kind": "transition", "prompt": "柔和暖色", "before": "m1.mp4", "after": "m2.mp4",
                        "beforeEndMs": 1200, "afterStartMs": 300,
                    })):
                        runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                              tool_call_id=name, store=store)
                        result = await context.node_manager.get_tool(name).arun({"runtime": runtime, **args})
                        self.assertTrue(studio.latest(store, name), str(result)[:800])
                return studio.latest(store, "propose_media")

            for model in (cfg.llm, cfg.vlm):
                model.api_key, model.base_url, model.model = "unused", "http://127.0.0.1:9", "offline"
            with patch("generation.request_once") as api:
                result = asyncio.run(exercise())
                api.assert_not_called()
            with self.assertRaises(ValueError):
                proposal_for(result, sources, ["real-b"])
            approved = proposal_for(result, sources, ["real-a", "real-b"])
            self.assertEqual(approved["costFen"], 100)
            self.assertEqual(approved["spec"]["before"], "real-a")
            self.assertIn("开场", approved["description"])
            self.assertNotIn(str(Path.cwd()), json.dumps(approved))
            import generation
            cfg.llm.base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
            assets = [item for item in sources.values()]
            job = {"approved": {**approved, "assetId": "g-" + str(uuid4())}, "assets": assets,
                   "selectedAssetIds": ["real-a"]}
            with patch("generation.request_once") as api, self.assertRaises(ValueError):
                asyncio.run(generation.generate_approved(job, "unused", Path.cwd(), cfg))
            api.assert_not_called()

    def test_four_types(self) -> None:
        """四类授权各执行一次，真实编码和验收，所有计费 POST 均由内存传输截获。"""
        with workspace() as cfg:
            from generation import IMAGE, SPEECH, VIDEO, MediaRequest, generate_approved, quote

            cfg.llm.base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
            video = sample_video()
            sources = [{"id": "a", "name": "a", "path": str(Path.cwd() / "sample.mp4")}]
            for kind, model, cost, content in [
                ("voice", SPEECH, 2, sample_voice()), ("transition", VIDEO, 100, video),
                ("decoration", IMAGE, 20, sample_image()), ("illustration", IMAGE, 20, sample_image()),
            ]:
                with self.subTest(kind=kind):
                    calls: list[httpx.Request] = []
                    output = Path.cwd() / kind
                    output.mkdir()
                    request = MediaRequest(kind=kind, prompt="晴" * 100, before="a", after="a")
                    approved = {**quote(request), "assetId": "g-" + str(uuid4())}
                    self.assertEqual(approved["costFen"], cost)
                    job: Data = {"assets": sources.copy(), "approved": approved}

                    def simulate(call: httpx.Request) -> httpx.Response:
                        """模拟不同模型的同步返回和任务轮询，OSS 下载必须与计费凭证隔离。"""
                        calls.append(call)
                        if call.url.host == BUCKET:
                            return httpx.Response(200, content=content)
                        if call.method == "GET":
                            payload = {"video_url": f"https://{BUCKET}/result", "task_status": "SUCCEEDED"}
                        elif model == SPEECH:
                            payload = {"audio": {"url": f"http://{BUCKET}/audio"}}
                        elif model == VIDEO:
                            payload = {"task_id": "generated", "task_status": "PENDING"}
                        else:
                            payload = {"choices": [{"message": {"content": [{"image": f"https://{BUCKET}/picture"}]}}]}
                        return httpx.Response(200, json={"output": payload})

                    client = httpx.AsyncClient(transport=httpx.MockTransport(simulate))
                    with patch("httpx.AsyncClient", return_value=client), patch("asyncio.sleep"):
                        result = asyncio.run(generate_approved(job, "unused", output, cfg))
                        with self.assertRaises(FileExistsError):
                            asyncio.run(generate_approved(job, "unused", output, cfg))
                    self.assertEqual(len([call for call in calls if call.method == "POST"]), 1)
                    body = json.loads(calls[0].content)
                    self.assertEqual(body["model"], model)
                    self.assertEqual(calls[-1].url.scheme, "https")
                    self.assertNotIn("Authorization", calls[-1].headers)
                    self.assertEqual(len(job["assets"]), 1 if kind == "voice" else 2)
                    self.assertNotIn("path", result)
                    path = Path(job["generated"][0]["path"])
                    self.assertTrue(path.is_file())
                    if model != SPEECH:
                        self.assertFalse(body["parameters"]["prompt_extend"])
                        self.assertTrue(body["parameters"]["watermark"])
                    if model == VIDEO:
                        self.assertEqual(body["parameters"]["duration"], 5)
                        self.assertEqual(body["parameters"]["resolution"], "720P")
                        self.assertNotEqual(body["input"]["first_frame_url"], body["input"]["last_frame_url"])
                        self.assertEqual(result["durationMs"], 5000)
                    if model == IMAGE:
                        self.assertEqual(body["parameters"]["n"], 1)
                    if kind == "decoration":
                        with Image.open(path) as image:
                            self.assertEqual(image.getpixel((0, 0))[-1], 0)
                            self.assertEqual(image.getpixel((40, 40))[-1], 255)
                    if kind == "voice":
                        self.assertEqual(result["durationMs"], 1000)

    def test_rejected_or_uncertain(self) -> None:
        """模型拒绝、超时、异常链接不得重发生成请求，也不能提交无效素材。"""
        with workspace() as cfg:
            from generation import MediaRequest, generate_approved, quote

            approved = {**quote(MediaRequest(kind="voice", prompt="你好")), "assetId": "g-" + str(uuid4())}
            for index, error in enumerate(("timeout", "refused", "link", "invalid", "proxy")):
                cfg.llm.base_url = "https://proxy.invalid" if error == "proxy" else "https://dashscope.aliyuncs.com"
                calls = []

                def fail(call: httpx.Request) -> httpx.Response:
                    """返回异常结果或超时。"""
                    calls.append(call)
                    if error == "timeout":
                        raise httpx.ReadTimeout("timeout")
                    if error == "refused":
                        return httpx.Response(400)
                    return httpx.Response(200, json={"output": {"audio": {"url": "https://untrusted.invalid/a"}}})

                output = Path.cwd() / str(index)
                output.mkdir()
                job: Data = {"assets": [], "approved": approved if error != "invalid" else {**approved, "costFen": 0}}
                client = httpx.AsyncClient(transport=httpx.MockTransport(fail))
                with patch("httpx.AsyncClient", return_value=client):
                    with self.assertRaises(ValueError if error in {"invalid", "proxy"} else RuntimeError):
                        asyncio.run(generate_approved(job, "unused", output, cfg))
                self.assertEqual(len(calls), 0 if error in {"invalid", "proxy"} else 1)
                self.assertNotIn("generated", job)
                self.assertFalse(any((output / "generated").glob("*")))


if __name__ == "__main__":
    unittest.main()
