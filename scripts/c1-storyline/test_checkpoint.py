"""C1 普通创作续做的离线集成测试。走真实 FireRed MCP 依赖、选镜、编排和渲染，只模拟模型回答。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import tempfile
from typing import Any
import unittest
from unittest.mock import patch
from uuid import uuid4

from langchain.tools import ToolRuntime
from run import stage_files, workspace
from test_conversation import SAMPLE

Data = dict[str, Any]
KEY = "a" * 64


class CheckpointTests(unittest.TestCase):
    """工作区间只传入授权素材和一份受控 JSON，不共用上轮 MCP 服务、目录或工具回执。"""

    def test_reselect_without_checkpoint(self) -> None:
        """仅选素材等任务也要清除被废弃的分组、脚本和原时间线，但不写入跨轮进度。"""
        with tempfile.TemporaryDirectory() as directory:
            job = {"outputDir": directory, "assets": [{"id": "a", "name": "样片", "path": str(SAMPLE)}]}
            asyncio.run(self.turn(job))
            self.assertFalse((Path(directory) / "checkpoint.json").exists())

    def test_resume_planning(self) -> None:
        """时间线失败后换临时目录继续，原文案入片且不再次调用画面模型。"""
        with tempfile.TemporaryDirectory() as directory:
            first = Path(directory) / "first"
            first.mkdir()
            base = {"checkpointKey": KEY, "assets": [{"id": "a", "name": "样片", "path": str(SAMPLE)}]}
            asyncio.run(self.turn({**base, "outputDir": str(first), "prompt": "先做样片"}))
            path = first / "checkpoint.json"
            saved = path.read_bytes()
            for value in (b"artifact_id", b"base64", b"path", b"private", b"/tmp/", b"m1.mp4"):
                self.assertNotIn(value, saved)
            second = Path(directory) / "second"
            second.mkdir()
            asyncio.run(self.turn({**base, "outputDir": str(second), "prompt": "继续", "resumeCheckpoint": str(path)}))
            self.assertEqual(saved, path.read_bytes())

    async def turn(self, job: Data) -> None:
        """前一轮模拟请求已经选镜、写稿但编排失败。后一轮直接编排并导出，随后尝试改变方向。"""
        with workspace() as cfg:
            from checkpoint import STEPS
            from open_storyline.mcp.sampling_requester import SamplingLLMClient
            from revisions import StudioStore
            from studio import (SESSION, StudioPlan, StudioScript, connect, current_render, delivery, latest,
                                messages_for, private_server)

            for model in (cfg.llm, cfg.vlm):
                model.api_key, model.model, model.base_url = "unused", "offline", "http://127.0.0.1:9"
            sources = stage_files(job, Path.cwd())
            store = StudioStore(cfg.project.outputs_dir, SESSION, job, sources)
            path = Path(job["outputDir"]) / "checkpoint.json"
            async with private_server(cfg, job, sources, store):
                _, context = await connect(cfg, store)

                async def invoke(name: str, **args: Any) -> None:
                    """复用本轮正式的工具限制、依赖注入及写入回执。"""
                    runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                          tool_call_id=str(uuid4()), store=store)
                    await context.node_manager.get_tool(name).arun({"runtime": runtime, **args})

                if "resumeCheckpoint" not in job:
                    self.assertFalse(store.restored)
                    with patch.object(SamplingLLMClient, "complete", side_effect=['{"caption":"窗边一景"}', "午后"]):
                        await invoke("load_media")
                        await invoke("split_shots", mode="default")
                        await invoke("understand_clips")
                        await invoke("filter_clips", mode="default")
                        await invoke("group_clips", mode="default")
                        await invoke("generate_script", user_request="保留原文", custom_script={
                            "title": "午后", "group_scripts": [{"group_id": "group_0001", "raw_text": "窗边慢时光"}],
                        })
                    if "checkpointKey" not in job:
                        from studio import analysis_for

                        await invoke("plan_timeline_pro", use_beats=False)
                        self.assertTrue(store.current_tracks())
                        self.assertTrue(analysis_for(store)["script"])
                        await invoke("filter_clips", mode="default")
                        self.assertFalse(analysis_for(store)["groups"])
                        self.assertFalse(analysis_for(store)["script"])
                        self.assertFalse(store.current_tracks())
                        with self.assertRaisesRegex(ValueError, "时间线尚未更新"):
                            await invoke("render_video")
                        return
                    with patch.object(StudioPlan, "process", side_effect=ValueError("private")):
                        await invoke("plan_timeline_pro", use_beats=False)
                    self.assertFalse(store.current_tracks())
                    self.assertEqual(tuple(json.loads(path.read_text())["nodes"]), STEPS)
                    return

                self.assertEqual(store.restored, STEPS)
                prompt = messages_for(job, sources, store)[0].content
                self.assertIn("generate_script", prompt)
                self.assertNotIn("窗边慢时光", prompt)
                self.assertFalse(store.current_tracks())
                self.assertFalse(current_render(store))
                with patch.object(SamplingLLMClient, "complete") as model:
                    await invoke("plan_timeline_pro", use_beats=False)
                    self.assertTrue(store.current_tracks())
                    await invoke("render_video", output_max_dimension_px=360)
                    result, _, video = delivery(current_render(store), "", sources)
                    self.assertTrue(video and video.is_file())
                    self.assertEqual(result["subtitles"][0]["text"], "窗边慢时光")
                    self.assertEqual(result["clips"][0]["assetId"], "a")
                    model.assert_not_awaited()
                writing, release = asyncio.Event(), asyncio.Event()

                async def delay_script(node: StudioScript, state: Any, inputs: Data) -> Data:
                    """模拟文案节点晚于另一次选镜返回。迟到的旧稿不得复活。"""
                    previous = latest(store, "generate_script")
                    writing.set()
                    await release.wait()
                    return previous

                with patch.object(StudioScript, "process", delay_script):
                    pending = asyncio.create_task(invoke("generate_script", user_request="改文案"))
                    try:
                        await asyncio.wait_for(writing.wait(), timeout=10)
                        await invoke("filter_clips", mode="default")
                    finally:
                        release.set()
                    with self.assertRaisesRegex(ValueError, "上游结果已变更"):
                        await pending
                self.assertFalse(latest(store, "generate_script"))
                self.assertFalse(latest(store, "group_clips"))
                self.assertTrue(latest(store, "understand_clips"))
                self.assertFalse(current_render(store))
                with self.assertRaisesRegex(ValueError, "时间线尚未更新"):
                    await invoke("render_video")
                self.assertEqual(tuple(json.loads(path.read_text())["nodes"]), STEPS[:4])

    def test_invalid_progress(self) -> None:
        """错误范围、跨原片、嵌入未经授权文件、损坏和过大回执均不可恢复。"""
        with workspace():
            from checkpoint import MAX_BYTES
            from revisions import StudioStore

            path = Path.cwd() / "prior" / "checkpoint.json"
            path.parent.mkdir()
            job = {"checkpointKey": KEY, "resumeCheckpoint": str(path), "outputDir": str(Path.cwd())}
            sources = {"m1.webp": {"id": "a", "name": "图片"}}
            row = {"media_id": "media_0001", "media_type": "image", "assetId": "a",
                   "metadata": {"width": 5, "height": 5}}

            def resume(key: str, nodes: Data) -> tuple[str, ...]:
                """不与写入目录共用历史节点。"""
                path.write_text(json.dumps({"checkpointKey": key, "nodes": nodes}))
                return StudioStore(Path.cwd() / str(uuid4()), "draft", job, sources).restored

            media = {"load_media": {"media": [row]}}
            self.assertFalse(resume("b" * 64, media))
            self.assertFalse(resume(KEY, {"load_media": {"media": [{**row, "assetId": "withdrawn"}]}}))
            self.assertFalse(resume(KEY, {"load_media": {"media": [{**row, "path": "/tmp/x", "base64": "abc"}]}}))
            self.assertFalse(resume(KEY, {**media, "propose_media": {"proposal": {}}}))
            self.assertFalse(resume(KEY, {**media, "generate_script": {}}))
            for content in (b"{", bytes(MAX_BYTES + 1)):
                path.write_bytes(content)
                self.assertFalse(StudioStore(Path.cwd() / str(uuid4()), "draft", job, sources).restored)
            self.assertEqual(resume(KEY, media), ("load_media",))
            for flags in ({"readOnly": True}, {"checkpointKey": None}):
                self.assertFalse(StudioStore(Path.cwd() / str(uuid4()), "draft", {**job, **flags}, sources).restored)

    def test_incomplete_or_large_analysis(self) -> None:
        """识别未完成或超过文件限额时仅保留可继续使用的分镜，不留上游异常。"""
        with workspace():
            from checkpoint import STEPS
            from revisions import StudioStore

            path = Path.cwd() / "checkpoint.json"
            sources = {"m1.webp": {"id": "a", "name": "图片"}}
            store = StudioStore(Path("artifacts"), "draft", {"checkpointKey": KEY, "outputDir": str(Path.cwd())}, sources)

            def save(name: str, payload: Data) -> None:
                """按原生接口写入节点成功回执，原始日志即使含有异常也不进入进度。"""
                store.save_result("draft", name, {"artifact_id": store.generate_artifact_id(name),
                                                  "summary": "private", "tool_excute_result": payload})

            save("load_media", {"media": [{"media_id": "media_0001", "path": "m1.webp", "media_type": "image",
                                           "metadata": {"width": 5, "height": 5}}]})
            save("split_shots", {"clips": [{"clip_id": "clip_0001", "path": "m1.webp", "kind": "image",
                                            "source_ref": {"media_id": "media_0001"}}]})
            with patch("checkpoint.MAX_BYTES", 1024):
                for text in ("Error: private", "no caption", "长" * 500, "阳光"):
                    save("understand_clips", {"overall": "Error: private",
                                              "clip_captions": [{"clip_id": "clip_0001", "caption": text}]})
                    self.assertNotIn("private", path.read_text())
                    self.assertLessEqual(path.stat().st_size, 1024)
                    count = 3 if text == "阳光" else 2
                    self.assertEqual(tuple(json.loads(path.read_text())["nodes"]), STEPS[:count])


if __name__ == "__main__":
    unittest.main()
