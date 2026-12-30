"""C1 工作稿恢复。只用临时合成片、真实的 FireRed 节点与本地渲染，模拟模型的画面描述。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import subprocess
import tempfile
from typing import Any
import unittest
from unittest.mock import patch
from uuid import uuid4

from langchain.tools import ToolRuntime
from run import stage_files, workspace

Data = dict[str, Any]


class DraftTests(unittest.TestCase):
    """成功编排与首次导出之间中断，可在独立工作区继续，但必须重新授权和导出。"""

    def setUp(self) -> None:
        """用三秒纯色原片准备封闭的任务目录，不使用线上原件。"""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        video = self.root / "source.mp4"
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", "color=gray:s=360x240:r=25:d=3",
                        "-c:v", "libx264", "-threads", "1", str(video)], check=True, timeout=15)
        self.job = {"checkpointKey": "b" * 64, "prompt": "延续上次剪辑",
                    "assets": [{"id": "source", "name": "纯色", "path": str(video)}]}

    def test_draft_recovery(self) -> None:
        """自动、手动两条路径均可续剪，不需要前一次编辑的回执或原有的临时目录。"""
        for automatic in (True, False):
            with self.subTest(automatic=automatic):
                first = self.root / str(uuid4())
                first.mkdir()
                asyncio.run(self.edit({**self.job, "outputDir": str(first)}, automatic))
                prior = first / "checkpoint.json"
                saved = prior.read_bytes()
                for value in (b"artifact_id", b"path", b"/tmp/", b"m1.mp4", b"base64"):
                    self.assertNotIn(value, saved)
                second = self.root / str(uuid4())
                second.mkdir()
                asyncio.run(self.edit({**self.job, "outputDir": str(second), "resumeCheckpoint": str(prior)}, automatic))
                self.assertEqual(prior.read_bytes(), saved)

    def test_draft_scope(self) -> None:
        """图层与音乐随当前授权失效。损坏或夹带路径的快照只丢弃工作稿，仍可重用有效分析。"""
        with workspace():
            from revisions import RevisionNode, ReviseInput, StudioStore

            sources = {"m1.mp4": {"id": "source", "name": "原片"}}
            media = {"media": [{"media_id": "media_0001", "path": "m1.mp4", "media_type": "video",
                                "metadata": {"duration": 3000, "width": 360, "height": 240, "has_audio": False,
                                             "fps": 25, "audio_sample_rate_hz": 0}}]}
            song = "music_" + str(uuid4())
            layers = [{"id": kind, "kind": kind, "name": kind, "durationMs": 1000,
                       "path": self.job["assets"][0]["path"]} for kind in ("voice", "effect", "decoration")]
            job = {**self.job, "music": [{"id": song, "durationMs": 2000, "name": "配乐"}],
                   "generated": layers, "outputDir": str(self.root)}
            store = StudioStore(Path("first"), "edit", job, sources)
            original = RevisionNode.apply(ReviseInput.model_validate({
                "video": [{"source": "m1.mp4", "startMs": 200, "endMs": 2000, "durationMs": 1500}],
                "voiceover": [{"assetId": "voice", "startMs": 100}],
                "decorations": [{"assetId": "decoration", "xPercent": 40}],
                "audioEffects": [{"assetId": "effect", "offsetMs": 100, "gainPercent": 50}],
                "sound": {"musicId": song, "volume": 40},
            }), {"load_media": media, "historyShots": {}, "layerInfo": store.layer_info})
            for name, payload in [("load_media", media), ("revise_timeline", original)]:
                store.save_result("edit", name, {"artifact_id": store.generate_artifact_id(name),
                                                 "summary": "离线回放", "tool_excute_result": payload})
            store.save_draft()
            prior = self.root / "checkpoint.json"
            raw = prior.read_text()

            def resume(**updates: Any) -> StudioStore:
                """恢复到另一任务目录和本轮的素材别名，不继承任何物理路径。"""
                dest = Path.cwd() / str(uuid4())
                return StudioStore(dest, "edit", {**job, "outputDir": str(dest),
                                                  "resumeCheckpoint": str(prior), **updates},
                                   {"m2.mp4": sources["m1.mp4"]})

            restored = resume()
            self.assertTrue(restored.restored_draft)
            original["tracks"]["video"][0]["source"] = "m2.mp4"
            self.assertEqual(restored.current_tracks(), original["tracks"])
            for flags in ({"music": []}, {"generated": layers[1:]}, {"generated": layers[:-1]},
                          {"checkpointKey": "d" * 64}, {"readOnly": True}):
                self.assertFalse(resume(**flags).restored_draft)
            for key, value in [("assetId", "withdrawn"), ("path", "/tmp/file"), ("playback_rate", float("nan")),
                               ("source_window", {"start": 1500, "end": 3300, "duration": 1800})]:
                edited = json.loads(raw)
                edited["draft"]["tracks"]["video"][0][key] = value
                prior.write_text(json.dumps(edited))
                blocked = resume()
                self.assertEqual(blocked.restored, ("load_media",))
                self.assertFalse(blocked.restored_draft or blocked.current_tracks())

    async def edit(self, job: Data, automatic: bool) -> None:
        """第一轮编排后再尝试错误编辑。第二轮核实草稿、继续修改、手动导出，再重跑上游。"""
        with workspace() as cfg:
            from checkpoint import STEPS
            from open_storyline.mcp.sampling_requester import SamplingLLMClient
            from studio import SESSION, StudioStore, connect, current_render, delivery, private_server

            for model in (cfg.llm, cfg.vlm):
                model.api_key, model.model, model.base_url = "unused", "offline", "http://127.0.0.1:9"
            sources = stage_files(job, Path.cwd())
            store = StudioStore(cfg.project.outputs_dir, SESSION, job, sources)
            path = Path(job["outputDir"]) / "checkpoint.json"
            async with private_server(cfg, job, sources, store):
                _, context = await connect(cfg, store)

                async def invoke(name: str, **args: Any) -> None:
                    """调用真实 MCP 工具，保留正常依赖检查和编辑回执。"""
                    runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                          tool_call_id=str(uuid4()), store=store)
                    await context.node_manager.get_tool(name).arun({"runtime": runtime, **args})

                if "resumeCheckpoint" not in job:
                    await invoke("load_media")
                    if automatic:
                        with patch.object(SamplingLLMClient, "complete", side_effect=['{"caption":"灰色背景"}', "灰色"]):
                            await invoke("split_shots", mode="default")
                            await invoke("understand_clips")
                            await invoke("filter_clips", mode="default")
                            await invoke("group_clips", mode="default")
                            await invoke("generate_script", user_request="原稿", custom_script={
                                "title": "灰色", "group_scripts": [{"group_id": "group_0001", "raw_text": "第一稿"}],
                            })
                            await invoke("plan_timeline_pro", use_beats=False)
                    else:
                        await invoke("revise_timeline", video=[{"source": "m1.mp4", "look": {"brightness": 10}}],
                                     subtitles=[{"text": "第一稿", "startMs": 0, "endMs": 2500}],
                                     effects=[{"kind": "zoom_in", "targetId": "shot-1"}], sound={"muteOriginal": True})
                    self.assertEqual(json.loads(path.read_text())["draft"]["tracks"]["video"][0]["assetId"], "source")
                    before = path.read_bytes()
                    with self.assertRaisesRegex(ValueError, "修订号"):
                        await invoke("revise_timeline", revision=99, subtitles=[])
                    self.assertEqual(before, path.read_bytes())
                    self.assertFalse(current_render(store))
                    return

                self.assertEqual(store.restored, STEPS if automatic else ("load_media",))
                self.assertTrue(store.restored_draft)
                self.assertEqual(store.revision, 0)
                self.assertFalse(store.pending_render or store.render_receipt or current_render(store))
                self.assertEqual(store.draft()["subtitles"][0]["text"], "第一稿")
                # 重读同一组媒体增加的临时属性不应清空已恢复的工作稿。
                await invoke("load_media")
                self.assertTrue(store.restored_draft)
                await invoke("revise_timeline", updateSubtitles=[{"id": "text-1", "text": "第二稿"}])
                await invoke("render_video", output_max_dimension_px=360)
                result, snapshot, video = delivery(current_render(store), "", sources)
                self.assertTrue(video and video.is_file())
                self.assertEqual(result["subtitles"][0]["text"], "第二稿")
                if not automatic:
                    self.assertTrue(result["sound"]["muteOriginal"])
                    self.assertEqual(snapshot["tracks"]["video"][0]["look"]["brightness"], 10)
                    self.assertEqual(snapshot["tracks"]["effects"][0]["kind"], "zoom_in")
                await invoke("filter_clips" if automatic else "split_shots", mode="default")
                self.assertFalse(store.restored_draft or store.current_tracks() or current_render(store))
                self.assertNotIn("draft", json.loads(path.read_text()))
                again = StudioStore(Path.cwd() / "fresh", SESSION, {**job, "resumeCheckpoint": str(path),
                                    "outputDir": str(self.root)}, sources)
                self.assertFalse(again.restored_draft or again.current_tracks())


if __name__ == "__main__":
    unittest.main()
