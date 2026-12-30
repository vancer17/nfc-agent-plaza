"""生成服务的离线契约测试。使用静音与模拟响应，不会外发任何素材或提交真实订单。"""
import asyncio
from pathlib import Path
import json
import os
import shutil
import subprocess
import unittest
from unittest.mock import patch
from uuid import uuid4
import wave

import httpx

from run import workspace
from test_generation import MUSIC_BUCKET, sample_voice
from cloud_audio import extract_speech, lines_from, transcribe


class AudioTests(unittest.TestCase):
    """下单和查单可跨进程执行，断开连接不能重复购买。"""

    def test_propose_without_video(self):
        """没有任何画面时可以提出试听需求，无需启动剪辑。"""
        from langchain_core.messages import AIMessage
        from langchain_core.outputs import ChatGeneration, ChatResult
        from langchain_openai import ChatOpenAI

        async def answer(llm, messages, **kw):
            name = next(x["function"]["name"] for x in kw["tools"] if x["function"]["name"].endswith("propose_media"))
            if messages[-1].type == "tool":
                message = AIMessage(content="试听")
            else:
                message = AIMessage(content="", tool_calls=[{"name": name, "args": {"kind": "music", "prompt": "轻快"}, "id": "x"}])
            return ChatResult(generations=[ChatGeneration(message=message)])

        with workspace() as cfg:
            from studio import create
            for model in (cfg.llm, cfg.vlm):
                model.api_key, model.model, model.base_url = "test", "fake", "http://127.0.0.1:9"
            with patch.object(ChatOpenAI, "_should_stream", return_value=False), patch.object(ChatOpenAI, "_agenerate", answer):
                result = asyncio.run(create(cfg, {"assets": [], "prompt": "试听", "capabilities": ["music"]}, {}))[0]
            self.assertTrue(result["proposal"]["spec"]["previewOnly"])

    def test_approved_music(self):
        with workspace() as cfg, patch.dict(os.environ, {"C1_BAILIAN_WORKSPACE_ID": "llm-mock"}):
            from generation import MediaRequest, generate_approved, quote
            request = MediaRequest(kind="music", prompt="轻快的器乐", seconds=12, previewOnly=True)
            order = {**quote(request), "assetId": "g-" + str(uuid4())}
            self.assertEqual(order["costFen"], 20)
            cfg.llm.base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
            job = {"assets": [], "approved": order, "generateOnly": True}
            original = Path.cwd() / "silence.mp3"
            subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", "anullsrc=d=12", str(original)], check=True)
            folder = Path.cwd() / "receipt"
            folder.mkdir()
            actions = []

            signed_path = "/result.mp3?Expires=123&Signature=test%2Fabc%2Bdef%3D"

            def serve(req: httpx.Request) -> httpx.Response:
                """模拟音乐提交、查单和加速域名下载，校验签名与凭证隔离。"""
                actions.append(req.method)
                if req.url.host == MUSIC_BUCKET:
                    self.assertEqual(req.url.scheme, "https")
                    self.assertEqual(req.url.raw_path, signed_path.encode())
                    self.assertNotIn("cookie", req.headers)
                    self.assertNotIn("authorization", req.headers)
                    if actions.count("GET") == 3:
                        raise httpx.ReadTimeout("模拟下载中断")
                    return httpx.Response(200, content=original.read_bytes())
                self.assertEqual(req.url.host, "llm-mock.cn-beijing.maas.aliyuncs.com")
                if req.method == "POST":
                    self.assertEqual(set(json.loads(req.content)["input"]), {"prompt"})
                    self.assertTrue(req.url.path.endswith("/music-synthesis"))
                    self.assertEqual(req.headers["X-DashScope-Async"], "enable")
                    return httpx.Response(200, json={"output": {"task_id": "original", "task_status": "PENDING"},
                                                      "usage": ["malformed"]})
                self.assertTrue(req.url.path.endswith("/tasks/original"))
                if actions.count("GET") == 1:
                    return httpx.Response(503, text="unavailable")
                return httpx.Response(200, json={"output": {"task_id": "original", "task_status": "SUCCEEDED",
                                                         "audio_url": "https://" + MUSIC_BUCKET + signed_path}})

            for attempt in range(4):
                client = httpx.AsyncClient(transport=httpx.MockTransport(serve), cookies={"session": "private"},
                                           headers={"Authorization": "Bearer private"})
                with patch("httpx.AsyncClient", return_value=client):
                    result = asyncio.run(generate_approved(job, "test", folder, cfg))
                if attempt < 3:
                    self.assertIsNone(result)
                    shutil.rmtree(folder / "generated")
                    job["providerTaskId"] = json.loads((folder / "provider.json").read_text())["taskId"]
            self.assertEqual(actions, ["POST"] + ["GET"] * 5)
            self.assertTrue((folder / "generated" / (order["assetId"] + ".m4a")).exists())
            self.assertAlmostEqual(result["durationMs"], 12000, delta=60)
            for receipt in folder.glob("*.json"):
                self.assertNotIn("Signature", receipt.read_text())

    def test_query_retry_limit(self):
        """连续临时失败只延后两次，拒绝访问不会自动重试，查单永远不发 POST。"""
        with workspace() as cfg, patch.dict(os.environ, {"C1_BAILIAN_WORKSPACE_ID": "llm-mock"}):
            from generation import MediaRequest, generate_approved, quote
            cfg.llm.base_url = "https://dashscope.aliyuncs.com/compatible-mode/v1"
            order = {**quote(MediaRequest(kind="music", prompt="器乐", seconds=12)), "assetId": "g-" + str(uuid4())}
            job = {"assets": [], "approved": order, "generateOnly": True, "providerTaskId": "original"}
            actions = []
            replies = iter([429, 502, 503, 403])

            def serve(req: httpx.Request) -> httpx.Response:
                """模拟连续限流、暂时失败和权限拒绝。"""
                actions.append((req.method, req.url.path))
                return httpx.Response(next(replies))

            for attempt in range(4):
                client = httpx.AsyncClient(transport=httpx.MockTransport(serve))
                with patch("httpx.AsyncClient", return_value=client):
                    if attempt < 2:
                        self.assertIsNone(asyncio.run(generate_approved(job, "test", Path.cwd(), cfg)))
                    else:
                        with self.assertRaises(RuntimeError):
                            asyncio.run(generate_approved(job, "test", Path.cwd(), cfg))
                shutil.rmtree("generated")
            self.assertEqual(actions, [("GET", "/api/v1/tasks/original")] * 4)

    def test_foreground(self):
        with workspace():
            path, dest = Path("stems.wav"), Path("front.wav")
            with wave.open(str(path), "wb") as audio:
                audio.setparams((2, 2, 16000, 0, "NONE", ""))
                audio.writeframes(bytes(64000))
            info = {"separated": True, "assignment": {"SPK_0": {"stem": 0}}, "noise_stem": 1}
            surround = Path("multi.wav")
            subprocess.run(["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i",
                            "anullsrc=d=1:cl=quad", str(surround)], check=True)
            extract_speech(surround, Path("speaker.wav"), info)
            with self.assertRaises(ValueError):
                extract_speech(path, dest, {**info, "separated": False})
            with self.assertRaises(ValueError):
                extract_speech(path, dest, {**info, "noise_stem": 0})
            extract_speech(path, dest, info)
            with wave.open(str(dest), "rb") as audio:
                self.assertEqual(audio.getnchannels(), 1)

    def test_recognition(self):
        with workspace():
            expected = {"sentence": {"words": [{"text": "春天", "punctuation": "。", "begin_time": 0, "end_time": 300},
                                             {"text": "你好", "begin_time": 500, "end_time": 900}]}}
            self.assertEqual(lines_from(expected, 850)[-1]["endMs"], 850)
            def serve(req):
                audio = json.loads(req.content)["input"]["messages"][0]["content"][0]["input_audio"]["data"]
                self.assertTrue(audio.startswith("data:audio/wav;base64,"))
                return httpx.Response(200, json={"output": expected})
            async def recognize():
                src = Path("fixture.wav")
                src.write_bytes(sample_voice())
                async with httpx.AsyncClient(transport=httpx.MockTransport(serve)) as client:
                    result = await transcribe(client, "https://example.invalid", "test", src, 1000, Path.cwd())
                    self.assertEqual(result["transcript"][1]["id"], "speech-2")
            asyncio.run(recognize())
            self.assertFalse(Path("speech.wav").exists())


if __name__ == "__main__":
    unittest.main()
