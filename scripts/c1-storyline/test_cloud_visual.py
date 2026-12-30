"""C1 百炼图像及镜头改画的断网验收。使用合成色块、随机噪声、模拟计费接口与真实 FFmpeg。"""

from __future__ import annotations

import asyncio
import base64
from io import BytesIO
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Any
import unittest
from unittest.mock import patch
from uuid import uuid4

import av
import httpx
import numpy as np
from PIL import Image

sys.dont_write_bytecode = True
from run import workspace, stage_files

Data = dict[str, Any]
BUCKET = "dashscope-result-bj.oss-cn-beijing.aliyuncs.com"


def movie(path: Path, provider: bool = False) -> None:
    """四秒原片仅中间两秒为红色且有高频噪声。模拟输出为绿色和低频噪声。"""
    picture = ("color=green:s=320x240:r=25:d=2" if provider else
               "color=black:s=320x240:r=25:d=4,drawbox=enable='gte(t,1)*lt(t,3)':color=red:t=fill")
    sound = ("anoisesrc=a=0.5:d=2:s=13,lowpass=f=300" if provider else
             "anoisesrc=a=0.5:d=2:s=17,highpass=f=9000,adelay=1000")
    subprocess.run(["ffmpeg", "-nostdin", "-n", "-loglevel", "error", "-f", "lavfi", "-i", picture,
                    "-f", "lavfi", "-i", sound, "-c:v", "libx264", "-threads", "1", "-c:a", "aac",
                    "-metadata", "comment=do-not-send", str(path)], check=True)


class CloudVisualTests(unittest.TestCase):
    """覆盖真实授权别名、业务空间异步请求、生成候选以及本地重混。"""

    def test_photo(self) -> None:
        """文字生成贴纸和参考改图分别报价，原图不携带元数据，透明输出保留半透明的白色细节。"""
        with workspace() as cfg:
            from cloud_visual import image_payload, image_result, reference_image
            from generation import MediaRequest, generate_approved, proposal_for, quote

            cfg.llm.base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
            src = Path.cwd() / "private.jpg"
            reference = Image.new("RGB", (480, 480), "blue")
            exif = Image.Exif()
            exif[270] = "do-not-send"
            reference.save(src, exif=exif)
            job: Data = {"assets": [{"id": "image-id", "name": "店图", "path": str(src)}],
                         "selectedAssetIds": ["image-id"]}
            drawing = quote(MediaRequest(kind="illustration", prompt="替换为纯色背景", source="m1.jpg"))
            sources = {"m1.jpg": job["assets"][0]}
            with self.assertRaises(ValueError):
                proposal_for({"proposal": drawing}, sources, ["different"])
            proposal = proposal_for({"proposal": drawing}, sources, job["selectedAssetIds"])
            self.assertEqual(proposal["costFen"], 13)
            self.assertIn("《店图》", proposal["description"])
            self.assertTrue(proposal["spec"]["previewOnly"])
            body = image_payload(proposal["spec"], proposal["kind"], job["assets"])
            self.assertNotIn("force_rgba", body["parameters"])
            self.assertTrue(body["parameters"]["consistent_edit"])
            encoded = body["input"]["messages"][0]["content"][0]["image"]
            self.assertNotIn(b"do-not-send", base64.b64decode(encoded.split(",")[1]))
            Image.new("RGBA", (2048, 2048), (255, 0, 0, 0)).save("hidden.png")
            encoded = reference_image(Path("hidden.png"))
            with Image.open(BytesIO(base64.b64decode(encoded.split(",")[1]))) as flattened:
                self.assertEqual(flattened.size, (1024, 1024))
                self.assertEqual(flattened.getpixel((1, 1)), (255, 255, 255))
            proposal = quote(MediaRequest(kind="decoration", prompt="白色半透明叶片", rgba=True))
            self.assertEqual(proposal["costFen"], 8)
            job["approved"] = {**proposal, "assetId": "g-" + str(uuid4())}
            image = Image.new("RGBA", (512, 512), (255, 255, 255, 0))
            image.putpixel((250, 250), (255, 255, 255, 120))
            buf = BytesIO()
            image.save(buf, "PNG")
            calls: list[httpx.Request] = []

            def reply(request: httpx.Request) -> httpx.Response:
                """只允许一次按文字生成，结果下载不携带请求密钥。"""
                calls.append(request)
                if request.url.host == BUCKET:
                    self.assertNotIn("Authorization", request.headers)
                    return httpx.Response(200, content=buf.getvalue())
                body = json.loads(request.content)
                self.assertEqual(request.headers["X-DashScope-Async"], "enable")
                self.assertTrue(request.url.path.endswith("/aigc/image-generation/generation"))
                self.assertEqual(body["model"], "qwen-image-3.5")
                self.assertTrue(body["parameters"]["force_rgba"])
                self.assertNotIn("consistent_edit", body["parameters"])
                self.assertEqual(len(body["input"]["messages"][0]["content"]), 1)
                result = {"choices": [{"message": {"content": [{"image": f"https://{BUCKET}/a.png"}]}}]}
                return httpx.Response(200, json={"output": {**result, "task_status": "SUCCEEDED", "task_id": "one"}})

            client = httpx.AsyncClient(transport=httpx.MockTransport(reply))
            with patch.dict(os.environ, C1_BAILIAN_WORKSPACE_ID="test"), patch("httpx.AsyncClient", return_value=client):
                result = asyncio.run(generate_approved(job, "unused", Path.cwd(), cfg))
            self.assertEqual([c.method for c in calls], ["POST", "GET"])
            self.assertEqual(result["kind"], "decoration")
            with Image.open(Path("generated") / (result["id"] + ".png")) as saved:
                self.assertEqual(saved.getpixel((250, 250)), (255, 255, 255, 120))
            with self.assertRaises(ValueError):
                opaque = Path("opaque.png")
                reference.save(opaque)
                image_result(opaque, Path("result.png"), "decoration")

    def test_clip(self) -> None:
        """视频只外发授权区间的无声画面。轮询不二次上传，成品采用本地原声，丢弃云端音轨。"""
        with workspace() as cfg:
            import studio
            from generation import MediaRequest, generate_approved, proposal_for, quote
            from langchain.tools import ToolRuntime
            from revisions import StudioStore

            cfg.llm.base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
            source = Path.cwd() / "source.mp4"
            edited = Path.cwd() / "edited.mp4"
            movie(source)
            movie(edited, provider=True)
            job: Data = {"assets": [{"id": "raw", "name": "门头", "path": str(source)}], "selectedAssetIds": ["raw"]}
            sources = stage_files(job, Path.cwd())
            args = {"kind": "transition", "prompt": "背景换成纯色", "source": "m1.mp4", "startMs": 1000, "stopMs": 3000}
            for end in [2900, 11001]:
                with self.assertRaises(ValueError):
                    quote(MediaRequest(**{**args, "stopMs": end}))

            async def capture() -> Data:
                """沿用生产工具和权限校验。已有普通转场权限时仍不允许上传一段视频。"""
                store = StudioStore(Path.cwd() / "artifacts", studio.SESSION, {"capabilities": ["transition"]}, sources)
                async with studio.private_server(cfg, job, sources):
                    _, context = await studio.connect(cfg, store)

                    async def invoke(name: str, args: Data) -> None:
                        """以真实 MCP 运行时注入本轮素材。"""
                        runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                              tool_call_id=name, store=store)
                        await context.node_manager.get_tool(name).arun({"runtime": runtime, **args})

                    await invoke("load_media", {})
                    with self.assertRaises(ValueError):
                        await invoke("propose_media", args)
                    store.capabilities = ["videoedit"]
                    await invoke("propose_media", args)
                    return proposal_for(studio.latest(store, "propose_media"), sources, ["raw"])

            proposal = asyncio.run(capture())
            self.assertEqual(proposal["costFen"], 240)
            self.assertIn("《门头》", proposal["description"])
            self.assertEqual(proposal["spec"]["source"], "raw")
            self.assertTrue(proposal["spec"]["previewOnly"])
            job["approved"] = {**proposal, "assetId": "g-" + str(uuid4())}
            escaped = {**job, "selectedAssetIds": ["other"]}
            Path("invalid").mkdir()
            with patch.dict(os.environ, C1_BAILIAN_WORKSPACE_ID="test"), self.assertRaises(ValueError):
                asyncio.run(generate_approved(escaped, "unused", Path.cwd() / "invalid", cfg))
            calls: list[httpx.Request] = []
            uploads: list[bytes] = []

            def upload(key: str, suffix: str, file: Path) -> str:
                """捕获上传的实际媒体数据。"""
                uploads.append(file.read_bytes())
                return "https://temporary.invalid/selection.mp4"

            def reply(request: httpx.Request) -> httpx.Response:
                """模拟接单、进行中和成功回执。"""
                calls.append(request)
                if request.url.host == BUCKET:
                    self.assertNotIn("Authorization", request.headers)
                    return httpx.Response(200, content=edited.read_bytes())
                if request.method == "POST":
                    self.assertTrue(request.url.path.endswith("/aigc/video-generation/video-synthesis"))
                    body = json.loads(request.content)
                    self.assertEqual(body["parameters"]["audio_setting"], "origin")
                    self.assertEqual(body["parameters"]["resolution"], "720P")
                    self.assertNotIn(str(source), request.content.decode())
                else:
                    self.assertTrue(request.url.path.endswith("/tasks/video-task"))
                status = ["PENDING", "RUNNING", "SUCCEEDED"][len(calls) - 1]
                return httpx.Response(200, json={"output": {
                    "task_id": "video-task", "task_status": status, "video_url": f"https://{BUCKET}/clip.mp4"}})

            with (patch.dict(os.environ, C1_BAILIAN_WORKSPACE_ID="test"), patch("cloud_visual.temporary_object", upload),
                  patch("cloud_audio.temporary_object") as cleanup):
                for attempt in range(3):
                    dest = Path.cwd() / str(attempt)
                    dest.mkdir()
                    client = httpx.AsyncClient(transport=httpx.MockTransport(reply))
                    with patch("httpx.AsyncClient", return_value=client):
                        result = asyncio.run(generate_approved(job, "unused", dest, cfg))
                    if attempt < 2:
                        self.assertIsNone(result)
                        cleanup.assert_not_called()
                        job["providerTaskId"] = json.loads(Path("0/provider.json").read_text())["taskId"]
                cleanup.assert_called_once_with(job["approved"]["assetId"], "mp4")
                # 查单网络中断只会等待原任务，不能清除远端可能仍在读取的临时文件。
                cleanup.reset_mock()
                Path("timeout").mkdir()

                def timeout(request: httpx.Request) -> httpx.Response:
                    """模拟已接单后的临时故障。"""
                    self.assertEqual(request.method, "GET")
                    raise httpx.ReadTimeout("offline")

                client = httpx.AsyncClient(transport=httpx.MockTransport(timeout))
                with patch("httpx.AsyncClient", return_value=client), self.assertRaises(RuntimeError):
                    asyncio.run(generate_approved(job, "unused", Path.cwd() / "timeout", cfg))
                self.assertEqual(json.loads(Path("timeout/failure.json").read_text())["reason"], "ReadTimeout")
                cleanup.assert_not_called()
            self.assertEqual([c.method for c in calls], ["POST", "GET", "GET", "GET"])
            self.assertEqual(len(uploads), 1)
            self.assertNotIn(b"do-not-send", uploads[0])
            with av.open(BytesIO(uploads[0])) as clip:
                self.assertFalse(clip.streams.audio)
                self.assertEqual(clip.duration, 2_000_000)
                pixels = [f.to_image().getpixel((10, 10)) for f in clip.decode(video=0)]
                self.assertEqual(len(pixels), 50)
                self.assertTrue(all(r > 200 and g < 40 for r, g, _ in pixels))
            path = dest / "generated" / (result["id"] + ".mp4")
            self.assertEqual(result["kind"], "transition")
            with av.open(str(path)) as final:
                self.assertTrue(final.streams.audio)
                self.assertGreater(next(final.decode(video=0)).to_image().getpixel((1, 1))[1], 80)
            pcm = subprocess.check_output(["ffmpeg", "-nostdin", "-loglevel", "error", "-i", str(path),
                                           "-vn", "-af", "highpass=f=8000", "-ac", "1", "-f", "f32le", "-"])
            self.assertGreater(np.std(np.frombuffer(pcm, dtype="<f4")), 0.02)


if __name__ == "__main__":
    unittest.main()
