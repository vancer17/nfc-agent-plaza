"""离线验证 C1 生成边界。支付和网络均不接入真实服务，使用合成静帧、静音 WAV 和本地测试视频。"""

from __future__ import annotations

import asyncio
from io import BytesIO, StringIO
import json
import os
from pathlib import Path
import subprocess
import sys
from typing import Any, AsyncIterator
import unittest
from unittest.mock import patch
from uuid import uuid4
import wave

import httpx
from PIL import Image, ImageDraw

sys.dont_write_bytecode = True
from run import main, save_json, stage_files, workspace

Data = dict[str, Any]
BUCKET = "dashscope-result-bj.oss-cn-beijing.aliyuncs.com"
MUSIC_BUCKET = "dashscope-a717.oss-accelerate.aliyuncs.com"


def run_stage(output: Path, job: Data) -> None:
    """模拟父进程交给入口的独立任务目录，使用测试凭据和内存传输。"""
    output.mkdir()
    path = output / "request.json"
    save_json(path, {**job, "outputDir": str(output)})
    with patch.object(sys, "argv", ["run.py", str(path)]), patch.dict(os.environ, {
        "C1_MODEL_API_KEY": "unused", "C1_MODEL_BASE_URL": "https://dashscope.aliyuncs.com",
    }):
        main()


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


class DownloadTests(unittest.IsolatedAsyncioTestCase):
    """验证所有生成模型共用的结果下载边界，不连接网络。"""

    async def test_reject_untrusted_urls(self) -> None:
        """精确匹配桶和主机，拒绝混入凭证、端口、控制字符或伪装域名的回执。"""
        def reject(request: httpx.Request) -> httpx.Response:
            """不可信的地址连首次请求也不允许发出。"""
            self.fail("已向未授权地址发出请求")

        with workspace():
            from generation import download
            async with httpx.AsyncClient(transport=httpx.MockTransport(reject)) as client:
                for url in [
                    f"ftp://{MUSIC_BUCKET}/a", f"//{MUSIC_BUCKET}/a", "https://127.0.0.1/a",
                    "https://dashscope-a718.oss-accelerate.aliyuncs.com/a",
                    "https://dashscope-result-fake.oss-cn-beijing.aliyuncs.com/a",
                    f"https://{MUSIC_BUCKET}.invalid/a", f"https://{BUCKET}@example.invalid/a",
                    f"https://user:pass@{MUSIC_BUCKET}/a", f"https://@{BUCKET}/a",
                    f"https://{MUSIC_BUCKET}:443/a", f"http://{BUCKET}:80/a", f"https://{BUCKET}:8888/a",
                    f"https://{MUSIC_BUCKET}/a#fragment", f"https://{BUCKET}\\@evil.invalid/a",
                    f"https://{BUCKET}/a\r\nHost: invalid", f"https://{BUCKET}/a%0D%0AHost:invalid",
                ]:
                    with self.subTest(url=url), self.assertRaises(ValueError):
                        await download(client, url, Path("asset"))

    async def test_failed_download(self) -> None:
        """跳转、下载中断及超限均不留下部分文件，错误不含签名。"""
        url = f"https://{MUSIC_BUCKET}/file?Signature=private"

        async def chunks() -> AsyncIterator[bytes]:
            """首块在限制内，下一块触发流式上限。"""
            yield b"abc"
            yield b"de"

        with workspace(), patch("generation.MAX_DOWNLOAD_BYTES", 4):
            from generation import download
            for failure in ("redirect", "timeout", "partial", "oversize", "chunked"):
                calls = []

                def serve(request: httpx.Request) -> httpx.Response:
                    """返回异常回执，即使客户端默认跟随重定向也不得访问第二个地址。"""
                    calls.append(request)
                    if failure == "redirect":
                        return httpx.Response(302, headers={"Location": "https://example.invalid/file"})
                    if failure == "timeout":
                        raise httpx.ReadTimeout(url)
                    if failure == "partial":
                        return httpx.Response(200, headers={"Content-Length": "4"}, content=b"abc")
                    if failure == "oversize":
                        return httpx.Response(200, headers={"Content-Length": "5"}, content=b"abcd")
                    return httpx.Response(200, content=chunks())

                path = Path("asset")
                async with httpx.AsyncClient(transport=httpx.MockTransport(serve), follow_redirects=True) as client:
                    with self.subTest(failure=failure), self.assertRaises(ValueError) as error:
                        await download(client, url, path)
                    self.assertNotIn("private", str(error.exception))
                    self.assertEqual(len(calls), 1)
                    self.assertFalse(path.exists())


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

    def test_recover_and_edit(self) -> None:
        """首次生成中断后只查询原任务。素材先独立交付，再以同一文件进行编排及失败重试。"""
        with workspace():
            from generation import MediaRequest, quote

            folder = Path.cwd()
            first, recovered = folder / "first", folder / "recovered"
            video = sample_video()
            source = {"id": "a", "name": "上一版生成的镜头.mp4", "path": str(folder / "sample.mp4")}
            request = MediaRequest(kind="transition", prompt="柔和过渡", before="a", after="a")
            approved = {**quote(request, {"a": source["name"]}), "assetId": "g-" + str(uuid4())}
            job = {"generateOnly": True, "approved": approved, "assets": [source]}
            calls: list[str] = []
            notices = StringIO()

            def simulate(call: httpx.Request) -> httpx.Response:
                """中断发生在供应商接单后，首次轮询时必须已交接任务编号。"""
                calls.append(call.method)
                if call.method == "POST":
                    return httpx.Response(200, json={"output": {"task_id": "paid-1", "task_status": "PENDING"}})
                if call.url.host == BUCKET:
                    return httpx.Response(200, content=video)
                self.assertEqual(call.url.path, "/api/v1/tasks/paid-1")
                self.assertEqual(json.loads((first / "provider.json").read_text()), {"taskId": "paid-1"})
                self.assertEqual(notices.getvalue().splitlines().count("provider_task"), 1)
                if len(calls) == 2:
                    raise httpx.ReadTimeout("模拟查询中断")
                return httpx.Response(200, json={"output": {"task_id": "paid-1", "task_status": "SUCCEEDED",
                                                             "video_url": f"https://{BUCKET}/result"}})

            transport = httpx.MockTransport(simulate)
            clients = [httpx.AsyncClient(transport=transport) for _ in range(3)]
            with patch.object(sys, "__stdout__", notices), patch("httpx.AsyncClient", side_effect=clients), \
                    patch("studio.create") as create, patch("asyncio.sleep"):
                run_stage(first, job)
                self.assertEqual(calls, ["POST"])
                with self.assertRaises(RuntimeError):
                    run_stage(folder / "query", {**job, "assets": [], "providerTaskId": "paid-1"})
                self.assertFalse((first / "result.json").exists())
                # 用户切回了无原片的旧稿。查询原任务不依赖素材名、原文件或最新价格。
                with patch("generation.generation_payload") as payload, patch("generation.quote") as price:
                    run_stage(recovered, {**job, "assets": [], "providerTaskId": "paid-1"})
                    payload.assert_not_called()
                    price.assert_not_called()
                create.assert_not_called()
            self.assertEqual(calls, ["POST", "GET", "GET", "GET"])
            receipt = json.loads((recovered / "result.json").read_text())
            self.assertEqual(set(receipt), {"generated"})
            [item] = receipt["generated"]
            self.assertEqual(item["id"], approved["assetId"])
            self.assertNotIn("path", item)
            path = recovered / "generated" / (item["id"] + ".mp4")
            self.assertEqual(path.read_bytes(), video)
            self.assertFalse((recovered / "video.mp4").exists())
            asset = {**item, "path": str(path)}
            edit = {"approved": approved, "assets": [source, asset], "generated": [asset]}
            with patch("generation.generate_approved") as generate, patch("studio.create") as create:
                with self.assertRaises(ValueError):
                    run_stage(folder / "missing", {**edit, "generated": []})
                create.return_value = ({"reply": "未完成"}, None, None)
                with self.assertRaises(RuntimeError):
                    run_stage(folder / "failed", edit)
                create.return_value = ({"reply": "完成"}, {"tracks": {}}, path)
                run_stage(folder / "edited", edit)
                generate.assert_not_called()
            self.assertEqual(path.read_bytes(), video)
            self.assertEqual((folder / "edited/video.mp4").read_bytes(), video)
            self.assertEqual(json.loads((folder / "edited/result.json").read_text()), {"reply": "完成"})

    def test_terminal_video_receipt(self) -> None:
        """只有原任务明确失败或取消才关闭恢复，下载中断、未知状态及其他任务的失败不算。"""
        with workspace() as cfg:
            from generation import MediaRequest, generate_approved, quote

            cfg.llm.base_url = "https://dashscope.aliyuncs.com"
            sample_video()
            source = {"id": "a", "name": "a", "path": str(Path.cwd() / "sample.mp4")}
            request = MediaRequest(kind="transition", prompt="柔和衔接", before="a", after="a")
            approved = {**quote(request), "assetId": "g-" + str(uuid4())}
            cases = [
                ("POST", "original", "FAILED", True),
                ("GET", "original", "FAILED", True),
                ("GET", "original", "CANCELED", True),
                ("GET", "other", "FAILED", False),
                ("GET", None, "FAILED", False),
                ("GET", "original", "UNKNOWN", False),
                ("GET", "original", "SUCCEEDED", False),
            ]
            for index, (method, returned, status, terminal) in enumerate(cases):
                with self.subTest(method=method, task=returned, status=status):
                    directory = Path.cwd() / str(index)
                    directory.mkdir()
                    ticket = directory / "provider.json"
                    job: Data = {"approved": approved, "assets": [source]}
                    if method == "GET":
                        job.update(providerTaskId="original", assets=[])
                        save_json(ticket, {"taskId": "original"})
                    calls: list[str] = []
                    notices = StringIO()

                    def simulate(call: httpx.Request) -> httpx.Response:
                        """供应商回复携带测试错误详情，模拟已生成视频的下载地址失效。"""
                        calls.append(call.method)
                        if call.url.host == BUCKET:
                            return httpx.Response(403)
                        result = {"task_status": status, "message": "保密详情", "video_url": f"https://{BUCKET}/test"}
                        if returned:
                            result["task_id"] = returned
                        return httpx.Response(200, json={"output": result})

                    client = httpx.AsyncClient(transport=httpx.MockTransport(simulate))
                    with patch.object(sys, "__stdout__", notices), patch("httpx.AsyncClient", return_value=client), \
                            self.assertRaises(RuntimeError):
                        asyncio.run(generate_approved(job, "unused", directory, cfg))
                    self.assertEqual(calls, [method, "GET"] if status == "SUCCEEDED" else [method])
                    self.assertEqual(json.loads(ticket.read_text()), {"taskId": "original", "failure": status}
                                     if terminal else {"taskId": "original"})
                    self.assertEqual(notices.getvalue().splitlines(), ["provider_failure"] if terminal else [])

    def test_invalid_resume_never_submits(self) -> None:
        """拒绝错误任务标识、同步操作冒充恢复及未获授权的生成，绝不降级为新的付费生成。"""
        with workspace():
            from generation import MediaRequest, quote

            with patch("generation.request_once") as post, patch("generation.video_result") as poll:
                invalid = [("transition", "../abc"), ("transition", ""), ("transition", None), ("voice", "valid-id")]
                for i, (kind, task) in enumerate(invalid):
                    request = MediaRequest(kind=kind, prompt="文案", before="a", after="a")
                    approved = {**quote(request), "assetId": "g-" + str(uuid4())}
                    with self.assertRaisesRegex(ValueError, "生成任务标识异常|仅过渡镜头"):
                        run_stage(Path.cwd() / str(i), {"generateOnly": True, "providerTaskId": task,
                                                        "assets": [], "approved": approved})
                with self.assertRaises(ValueError):
                    run_stage(Path.cwd() / "no-approval", {"generateOnly": True, "assets": []})
                post.assert_not_called()
                poll.assert_not_called()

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
