"""离线执行 C1 原生工具、跨进程等价的快照恢复和真实渲染。使用安装脚本创建的 Python 运行。"""

from __future__ import annotations

import asyncio
from collections.abc import Awaitable, Callable
import json
from pathlib import Path
import subprocess
import sys
from typing import Any, TYPE_CHECKING
import unittest
import wave

sys.dont_write_bytecode = True
from run import save_json, stage_files, workspace

if TYPE_CHECKING:
    from open_storyline.config import Settings
    from revisions import StudioStore

MEDIA = Path(__file__).resolve().parents[2] / "public/a2"


def sample_layers(folder: Path) -> dict[str, Any]:
    """用纯色图层、短噪声及仓库内无声样片模拟已获批产物，跳过付费请求。"""
    import numpy as np
    from PIL import Image

    voice, sticker, page = folder / "speech.wav", folder / "art.png", folder / "page.png"
    with wave.open(str(voice), "wb") as audio:
        audio.setparams((1, 2, 24000, 0, "NONE", ""))
        audio.writeframes(np.random.default_rng(7).integers(-1800, 1800, 9600, dtype=np.int16).tobytes())
    Image.new("RGBA", (70, 70), (255, 0, 0, 240)).save(sticker)
    Image.new("RGB", (180, 320), (0, 30, 250)).save(page)
    generated = [
        {"id": "g-transition", "kind": "transition", "name": "过渡", "path": str(MEDIA / "bowl-arrives.mp4")},
        {"id": "g-page", "kind": "illustration", "name": "插画", "path": str(page)},
        {"id": "g-art", "kind": "decoration", "name": "贴纸", "path": str(sticker)},
        {"id": "g-voice", "kind": "voice", "name": "配音", "durationMs": 400, "path": str(voice)},
    ]
    original = {"id": "a0", "name": "开头", "path": str(MEDIA / "window-lunch.mp4")}
    return {"assets": [original, *generated[:3]], "generated": generated}


class StudioTests(unittest.TestCase):
    """不调用模型，使用官方 MCP 工具及导出的实际视频验收修改能力。"""

    def test_shot_boundaries(self) -> None:
        """验证弱对比硬切、最短镜头及连续运动中的单帧闪光。检测失败时保留整段并提示。"""
        with workspace() as cfg:
            from open_storyline.nodes.node_summary import NodeSummary
            from shots import StudioShots, scene_times

            self.assertEqual(scene_times(MEDIA / "bowl-arrives.mp4"), [3.0, 6.0])
            self.assertEqual(scene_times(MEDIA / "today-order.mp4"), [3.0, 7.0])
            continuous = Path.cwd() / "continuous.mp4"
            subprocess.run([
                "ffmpeg", "-v", "error", "-f", "lavfi", "-i",
                "testsrc2=d=4:r=20,fade=t=in:d=1,fade=t=out:d=1:st=3,drawbox=enable='eq(n,40)':color=white:t=fill",
                "-c:v", "libx264", "-threads", "1", str(continuous),
            ], check=True)
            self.assertEqual(scene_times(continuous), [])
            node, summary = StudioShots(cfg), NodeSummary()

            def split(path: Path) -> list[dict[str, Any]]:
                """按集成时使用的原片结构读取检测结果，不落盘临时视频片段。"""
                clips, next_index = node._process_video_media_item(
                    media_id="m", media_item={"media_id": "m", "media_type": "video",
                                             "path": str(path), "metadata": {"duration": 12000}},
                    output_directory=Path.cwd(), starting_clip_index=2, node_summary=summary,
                    min_shot_duration_milliseconds=3500, max_shot_duration_milliseconds=10000)
                self.assertEqual(next_index, 2 + len(clips))
                self.assertTrue(all(clip["path"] == str(path) for clip in clips))
                return clips

            clips = split(MEDIA / "bowl-arrives.mp4")
            self.assertEqual([(c["clip_id"], c["source_ref"]["start"], c["source_ref"]["end"]) for c in clips],
                             [("clip_0002", 0, 6000), ("clip_0003", 6000, 12000)])
            self.assertEqual(len(split(Path("unreadable.mp4"))), 1)
            self.assertTrue(summary.log_warn)

    def test_revision_roundtrip(self) -> None:
        """两段公开原片剪成一份短稿，重开后只改字幕。"""
        with workspace() as cfg:
            asyncio.run(self.exercise(cfg))

    async def check_revision_state(self, store: StudioStore, invoke: Callable[..., Awaitable[str]]) -> None:
        """用同一轮真实 MCP 回执续改，验证删除和分割后，旧位置不能静默指向其他对象。"""
        await invoke("load_media")
        self.assertEqual(store.revision, 0)
        windows = [{"startMs": i * 500, "endMs": (i + 1) * 500} for i in range(3)]
        first = await invoke("revise_timeline", video=[{"source": "m1.mp4", **w} for w in windows],
                             subtitles=[{"text": text, **w} for text, w in zip("甲乙丙", windows)])
        self.assertIn("revision=1", first)
        self.assertIn("shot-3", first)
        self.assertIn("text-3", first)
        deleted = await invoke("revise_timeline", revision=1, deleteRanges=[windows[0]])
        before = store.current_tracks()
        self.assertEqual([item["text"] for item in before["subtitles"]], ["乙", "丙"])
        replies = [deleted]
        for stale in (
            {"updateSubtitles": [{"id": "text-2", "text": "乙改"}]},
            {"revision": 1, "replaceShots": [{"id": "shot-2", "source": "m2.mp4"}]},
            {"revision": 1, "deleteRanges": [windows[0]]},
            {"effects": [{"targetId": "shot-2", "kind": "zoom_in"}]},
        ):
            with self.assertRaises(ValueError) as conflict:
                await invoke("revise_timeline", **stale)
            replies.append(str(conflict.exception))
            self.assertEqual(store.revision, 2)
            self.assertEqual(store.current_tracks(), before)
            self.assertIsNone(store.pending_render)
        for reply in replies:
            for token in ("revision=2", "shot-1", "shot-2", "text-1", "text-2", "乙", "丙"):
                self.assertIn(token, reply)
            for token in ("shot-3", "text-3", "甲"):
                self.assertNotIn(token, reply)

        changed = await invoke("revise_timeline", revision=2,
                               updateSubtitles=[{"id": "text-1", "text": "乙改"}],
                               replaceShots=[{"id": "shot-1", "source": "m2.mp4"}])
        self.assertIn("revision=3", changed)
        self.assertIn("乙改", changed)
        tracks = store.current_tracks()
        self.assertEqual([item["text"] for item in tracks["subtitles"]], ["乙改", "丙"])
        self.assertEqual([item["source"] for item in tracks["video"]], ["m2.mp4", "m1.mp4"])
        self.assertEqual(tracks["video"][1], before["video"][1])

        # 把第一个镜头从中间切开，旧 shot-2 仍然存在，但现在表示第一个镜头的后半段。
        split = await invoke("revise_timeline", revision=3, deleteRanges=[{"startMs": 100, "endMs": 400}])
        self.assertIn("revision=4", split)
        self.assertIn("shot-3", split)
        self.assertNotIn("text-3", split)
        with self.assertRaisesRegex(ValueError, "revision=4"):
            await invoke("revise_timeline", revision=3, replaceShots=[{"id": "shot-2", "source": "m2.mp4"}])
        await invoke("revise_timeline", revision=4, replaceShots=[{"id": "shot-3", "source": "m2.mp4"}])
        shots = store.current_tracks()["video"]
        self.assertEqual([(s["source"], s["source_window"]["start"], s["source_window"]["end"]) for s in shots],
                         [("m2.mp4", 0, 100), ("m2.mp4", 400, 500), ("m2.mp4", 0, 500)])

        # 同一稿上并发的两次改字只有一次生效，另一份请求收到的索引必须反映胜出的修改。
        outcomes = await asyncio.gather(*(
            invoke("revise_timeline", revision=5, updateSubtitles=[{"id": "text-1", "text": text}])
            for text in ("初春", "盛夏")
        ), return_exceptions=True)
        self.assertEqual(sum(isinstance(result, ValueError) for result in outcomes), 1)
        self.assertEqual(sum(isinstance(result, str) for result in outcomes), 1)
        winner = store.current_tracks()["subtitles"][0]["text"]
        self.assertIn(winner, ("初春", "盛夏"))
        for result in outcomes:
            self.assertIn("revision=6", str(result))
            self.assertIn(winner, str(result))

        # 大稿回执引导读取只读索引，验证文件已发布最新修订和真实的末段时间。
        long_edit = await invoke("revise_timeline", revision=6, video=[
            {"source": "m1.mp4", "startMs": i * 100, "endMs": (i + 1) * 100} for i in range(60)
        ])
        self.assertIn("/input/draft.json", long_edit)
        draft = json.loads(Path("draft.json").read_text())
        self.assertEqual(draft["revision"], 7)
        self.assertEqual(draft["clips"][-1], {
            "id": "shot-60", "source": "m1.mp4", "startMs": 5900, "endMs": 6000,
            "sourceStartMs": 5900, "sourceEndMs": 6000,
        })

    async def exercise(self, cfg: Settings) -> None:
        """用私有套接字复用生产工具，离线端点不可访问，执行中无需凭据。"""
        import av
        import numpy as np
        from langchain.tools import ToolRuntime
        from langchain_core.messages import AIMessage, ToolMessage
        from generation import proposal_for
        from revisions import StudioStore
        from studio import SESSION, connect, current_render, delivery, latest, private_server, render_pending

        for model in (cfg.llm, cfg.vlm):
            model.api_key = "unused"
            model.base_url = "http://127.0.0.1:9"
            model.model = "offline"
        files = ["window-lunch.mp4", "bowl-arrives.mp4"]
        sources = stage_files({"assets": [
            {"name": name, "id": f"a{i}", "path": str(MEDIA / name)} for i, name in enumerate(files)
        ]}, Path.cwd())
        first = Path.cwd() / "first"
        store = StudioStore(first, SESSION, {}, sources)

        async with private_server(cfg):
            _, context = await connect(cfg, store)

            async def invoke(name: str, *, succeeds: bool = True, **kwargs: Any) -> str:
                """直接驱动已注册工具，经生产参数校验与依赖注入，返回模型可见的工具消息。"""
                runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                      tool_call_id=name, store=store)
                tool = context.node_manager.get_tool(name)
                prior = store.get_latest_meta(session_id=SESSION, node_id=name)
                result = await tool.arun({"runtime": runtime, **kwargs})
                current = store.get_latest_meta(session_id=SESSION, node_id=name)
                self.assertEqual(bool(current and current != prior), succeeds, str(result)[:1200])
                return str(result.content if isinstance(result, ToolMessage) else result.update["messages"][-1].content)

            await invoke("load_media")
            await invoke("revise_timeline", video=[
                {"source": "m1.mp4", "startMs": 0, "endMs": 500},
                {"source": "m2.mp4", "startMs": 0, "endMs": 500},
            ], subtitles=[{"text": "预告", "startMs": 0, "endMs": 500}])
            await invoke("render_video", output_max_dimension_px=360, aspect_ratio="9:16", stroke_width=6)
            a, before, src = delivery(latest(store, "render_video"), "", sources)
            save_json(first / "snapshot.json", before)
            self.assertEqual([clip["assetId"] for clip in a["clips"]], ["a0", "a1"])
            self.assertNotIn(str(Path.cwd()), json.dumps(before))
            with av.open(str(src)) as movie:
                original = next(movie.decode(video=0)).to_image().tobytes()
            self.assertTrue(current_render(store))
            store.save_result(SESSION, "group_clips", {
                "artifact_id": store.generate_artifact_id("group_clips"),
                "summary": "重新选镜", "tool_excute_result": {"groups": []},
            })
            self.assertFalse(current_render(store))

            store = StudioStore(Path.cwd() / "second", SESSION, {"baseDir": str(first), "baseVersion": 1}, sources)
            await invoke("load_media")
            await invoke("revise_timeline", subtitles=[{"text": "上新", "startMs": 0, "endMs": 500}])
            await invoke("render_video", stroke_width=2)
            b, after, dst = delivery(latest(store, "render_video"), "", sources)
            self.assertEqual(b["clips"], a["clips"])
            self.assertEqual(b["subtitles"][0]["text"], "上新")
            self.assertEqual(before["style"], after["style"])
            with av.open(str(dst)) as movie:
                self.assertNotEqual(original, next(movie.decode(video=0)).to_image().tobytes())
            self.assertEqual(json.loads((first / "snapshot.json").read_text()), before)
            second = Path.cwd() / "second"
            save_json(second / "snapshot.json", after)
            store.save_result(SESSION, "generate_script", {
                "artifact_id": store.generate_artifact_id("generate_script"),
                "summary": "重新编写文案", "tool_excute_result": {"texts": []},
            })
            self.assertFalse(current_render(store))
            store = StudioStore(Path.cwd() / "third", SESSION, {
                "baseDir": str(second), "baseVersion": 2,
                "versionRefs": [{"version": 1, "dir": str(first)}],
            }, sources)
            await invoke("load_media")
            await invoke("revise_timeline", video=[{"source": "v1-2"}, {"source": "v2-1"}])
            tracks = store.current_tracks()
            self.assertEqual([shot["source"] for shot in tracks["video"]], ["m2.mp4", "m1.mp4"])
            self.assertEqual(tracks["subtitles"][0]["text"], "上新")
            with self.assertRaises(ValueError):
                await invoke("load_media", inputs=[{"path": "/not-an-asset"}])

            # 重新加载时缺少其中一个源片，旧稿整份不可引用，不能偷偷读取原路径。
            reduced = StudioStore(Path.cwd() / "limited", SESSION, {
                "versionRefs": [{"version": 1, "dir": str(first)}],
            }, {"m1.mp4": sources["m1.mp4"]})
            self.assertEqual(reduced.shots, {})

            # 真正编码一条同时有首尾淡入淡出、缩放、叠化与文字动效的成片。
            effects = [
                {"targetId": "shot-1", "kind": "fade_in", "durationMs": 150},
                {"targetId": "shot-1", "kind": "zoom_in", "durationMs": 500},
                {"targetId": "shot-2", "kind": "dissolve", "durationMs": 200},
                {"targetId": "shot-2", "kind": "fade_out", "durationMs": 150},
                {"targetId": "text-1", "kind": "text_rise", "durationMs": 200},
            ]
            await invoke("revise_timeline", revision=1, effects=effects)
            await invoke("render_video")
            c, styled, path = delivery(latest(store, "render_video"), "", sources)
            self.assertEqual(c["effects"], effects)
            self.assertEqual(c["durationMs"], a["durationMs"])
            with av.open(str(path)) as movie:
                frames = [frame.to_ndarray(format="rgb24") for frame in movie.decode(video=0)]
            self.assertLess(frames[0].mean(), 2)
            self.assertGreater(frames[6].mean(), 20)
            self.assertLess(frames[-1].mean(), frames[-6].mean() / 2)
            third = Path.cwd() / "third"
            save_json(third / "snapshot.json", styled)
            store = StudioStore(Path.cwd() / "fourth", SESSION, {"baseDir": str(third), "baseVersion": 3}, sources)
            await invoke("load_media")
            await invoke("revise_timeline", subtitles=[{"text": "尝鲜", "startMs": 0, "endMs": 500}])
            self.assertEqual(store.current_tracks()["effects"], effects)
            for direction in ("wipe_left", "wipe_right"):
                await invoke("revise_timeline", revision=store.revision, effects=[
                    {"targetId": "shot-2", "kind": direction, "durationMs": 400},
                    {"targetId": "text-1", "kind": "text_fade"},
                    {"targetId": "shot-1", "kind": "zoom_out"},
                ])
                await invoke("render_video")
                _, _, wipe = delivery(latest(store, "render_video"), "", sources)
                with av.open(str(wipe)) as movie:
                    scene = [frame.to_ndarray(format="rgb24").astype(float) for frame in movie.decode(video=0)]
                middle = len(scene) // 2
                diff = np.abs(scene[middle + 4] - scene[middle - 1])
                left, right = diff[:, :40].mean(), diff[:, -40:].mean()
                changed, held = (right, left) if direction == "wipe_left" else (left, right)
                self.assertGreater(changed, held * 2)
            await invoke("revise_timeline", revision=3, effects=[])
            self.assertEqual(store.current_tracks()["effects"], [])
            self.assertEqual(store.current_tracks()["subtitles"][0]["text"], "尝鲜")
            messages = [
                AIMessage(content="", tool_calls=[{"name": "revise_timeline", "args": {}, "id": "revise_timeline"}]),
                ToolMessage(content="已更新", tool_call_id="revise_timeline"),
                AIMessage(content="等待渲染"),
            ]
            self.assertTrue(latest(store, "render_video"))
            self.assertFalse(current_render(store))
            failed = [*messages, ToolMessage(content="未生效", status="error", tool_call_id="revise_timeline")]
            self.assertFalse(await render_pending(failed, store, context))
            invalid = AIMessage(content="", invalid_tool_calls=[
                {"name": "render_video", "args": "{", "id": "invalid", "error": "参数不完整"},
            ])
            self.assertFalse(await render_pending([*messages, invalid], store, context))
            # 同轮先导出、再修改，旧成片不得交付。收尾必须真正渲染这次移除动效后的新稿。
            cleaned = await render_pending(messages, store, context)
            self.assertNotEqual(cleaned["output_path"], str(wipe))
            self.assertEqual(cleaned["snapshot"]["tracks"]["effects"], [])
            self.assertTrue(current_render(store))
            self.assertFalse(current_render(store, messages))
            await invoke("render_video", succeeds=False, change_settings=True, aspect_ratio="unsupported")
            self.assertTrue(latest(store, "render_video"))
            self.assertFalse(current_render(store))
            self.assertFalse(await render_pending(messages, store, context))
            await invoke("render_video")
            exported = [
                AIMessage(content="", tool_calls=[{"name": "render_video", "args": {}, "id": "render_video"}]),
                ToolMessage(content="已导出", tool_call_id="render_video"),
            ]
            self.assertTrue(current_render(store, exported))
            self.assertFalse(current_render(store, [*exported, invalid]))
            with self.assertRaises(ValueError):
                await invoke("revise_timeline", unauthorized=True)
            self.assertFalse(current_render(store))
            self.assertFalse(await render_pending(messages, store, context))

            store = StudioStore(Path.cwd() / "revision-state", SESSION, {}, sources)
            await self.check_revision_state(store, invoke)

            # 原片仅有一个镜头且无字幕，剪去其中一段也必须保留后面的画面和原速。
            store = StudioStore(Path.cwd() / "local-cut", SESSION, {}, sources)
            await invoke("load_media")
            await invoke("revise_timeline", video=[{"source": "m1.mp4", "endMs": 12000}])
            await invoke("revise_timeline", revision=1, deleteRanges=[{"startMs": 1000, "endMs": 3000}])
            await invoke("render_video", output_max_dimension_px=360)
            excerpt, draft, _ = delivery(latest(store, "render_video"), "", sources)
            self.assertEqual([(v["sourceStartMs"], v["sourceEndMs"]) for v in excerpt["clips"]],
                             [(0, 1000), (3000, 12000)])
            self.assertAlmostEqual(excerpt["durationMs"], 10000, delta=60)
            self.assertEqual([v["playback_rate"] for v in draft["tracks"]["video"]], [1, 1])
            self.assertEqual(excerpt["subtitles"], [])

            # 未授权时仅允许报价，不会触发生成或渲染。
            store = StudioStore(Path.cwd() / "quote", SESSION, {}, sources)
            await invoke("load_media")
            await invoke("propose_media", kind="transition", prompt="平滑过渡", before="m1.mp4", after="m2.mp4")
            proposal = proposal_for(latest(store, "propose_media"), sources, ["a0", "a1"])
            self.assertEqual(proposal["spec"]["after"], "a1")
            with self.assertRaises(ValueError):
                await invoke("render_video")
            self.assertFalse(latest(store, "render_video"))

            # 重新按授权清单装载四种已生成的素材，不访问任何生成服务。
            job = sample_layers(Path.cwd())
            Path(cfg.project.media_dir).rename("previous")
            sources = stage_files(job, Path.cwd())
            fifth = Path.cwd() / "fifth"
            store = StudioStore(fifth, SESSION, {**job, "approved": {"assetId": "g-voice"}}, sources)
            await invoke("load_media")
            with self.assertRaises(ValueError):
                await invoke("propose_media", kind="voice", prompt="不能重复报价")
            await invoke("revise_timeline", video=[
                {"source": "m3.png", "durationMs": 500},
                {"source": "m2.mp4", "endMs": 500},
            ], effects=[{"kind": "zoom_in", "targetId": "shot-2"}])
            with self.assertRaises(ValueError):
                await invoke("render_video")
            await invoke("revise_timeline", revision=1, voiceover=[{"assetId": "g-voice", "startMs": 100}],
                         decorations=[{"assetId": "g-art", "position": "top_left"}])
            await invoke("render_video", output_max_dimension_px=360)
            _, with_layers, movie_path = delivery(latest(store, "render_video"), "", sources)
            self.assertNotIn(str(Path.cwd()), json.dumps(with_layers))
            save_json(fifth / "snapshot.json", with_layers)
            store = StudioStore(Path.cwd() / "sixth", SESSION, {**job, "baseDir": str(fifth), "baseVersion": 5}, sources)
            await invoke("load_media")
            self.assertFalse(await render_pending(messages, store, context))
            await invoke("revise_timeline", subtitles=[{"text": "续改", "startMs": 100, "endMs": 700}])
            finished = await render_pending(messages, store, context)
            self.assertTrue(finished)
            self.assertFalse(await render_pending(messages, store, context))
            _, reopened, next_path = delivery(finished, "", sources)
            for track in ("video", "decorations", "voiceover", "effects"):
                self.assertEqual(with_layers["tracks"][track], reopened["tracks"][track])
            for output in (movie_path, next_path):
                with av.open(str(output)) as movie:
                    frame = next(movie.decode(video=0)).to_ndarray(format="rgb24")
                    self.assertGreater(frame[20, 20, 0], 200)
                    self.assertGreater(frame[120, 120, 2], 200)
                with av.open(str(output)) as movie:
                    self.assertGreater(max(abs(f.to_ndarray()).max() for f in movie.decode(audio=0)), 0.005)

            # 通过真正的 MCP 工具删去图片及配音中间一段，再重开局部改字和等时替换。
            await invoke("revise_timeline", revision=1, deleteRanges=[{"startMs": 200, "endMs": 300}])
            await invoke("render_video")
            cut, saved, cut_path = delivery(latest(store, "render_video"), "", sources)
            self.assertAlmostEqual(cut["durationMs"], 900, delta=60)
            self.assertEqual([clip["assetId"] for clip in cut["clips"]], ["g-page", "g-page", "g-transition"])
            self.assertEqual(cut["subtitles"][0]["endMs"], 600)
            self.assertEqual(cut["effects"][0]["targetId"], "shot-3")
            self.assertEqual([part["source_window"] for part in saved["tracks"]["voiceover"]],
                             [{"start": 0, "end": 100}, {"start": 200, "end": 400}])
            self.assertEqual(saved["tracks"]["decorations"][0]["timeline_window"]["end"], 900)
            self.assertNotIn(str(Path.cwd()), json.dumps(saved))
            with av.open(str(cut_path)) as movie:
                self.assertTrue(movie.streams.audio)
                self.assertTrue(movie.streams.video)
            sixth = Path.cwd() / "sixth"
            save_json(sixth / "snapshot.json", saved)
            store = StudioStore(Path.cwd() / "seventh", SESSION, {**job, "baseDir": str(sixth), "baseVersion": 6}, sources)
            await invoke("load_media")
            await invoke("revise_timeline", updateSubtitles=[{"id": "text-1", "text": "只改一句"}],
                         replaceShots=[{"id": "shot-3", "source": "m1.mp4", "startMs": 500}])
            await invoke("render_video")
            changed, restored, _ = delivery(latest(store, "render_video"), "", sources)
            self.assertEqual(changed["clips"][:2], cut["clips"][:2])
            self.assertEqual(changed["clips"][2]["sourceStartMs"], 500)
            self.assertEqual(changed["clips"][2]["sourceEndMs"], 1000)
            self.assertEqual(changed["clips"][2]["assetId"], "a0")
            self.assertEqual(changed["subtitles"], [{**cut["subtitles"][0], "text": "只改一句"}])
            for key in ("voiceover", "decorations", "effects"):
                self.assertEqual(restored["tracks"][key], saved["tracks"][key])
            self.assertEqual(json.loads((sixth / "snapshot.json").read_text()), saved)


if __name__ == "__main__":
    unittest.main()
