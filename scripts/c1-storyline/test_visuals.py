"""本地构图、调色和字幕验收。合成双色试卡和测试音走真实工具、快照及成片。"""

from __future__ import annotations

import asyncio
import copy
from pathlib import Path
import subprocess
import unittest
from typing import Any, TYPE_CHECKING

from run import save_json, stage_files, workspace
from test_speech import sample_tracks

if TYPE_CHECKING:
    from open_storyline.config import Settings


class VisualTests(unittest.TestCase):
    """修改一镜一句、跨版续调、撤销和输入边界。"""

    def test_scoped_changes(self) -> None:
        """同一原片只有指定镜头变动，删段时同步迁移参数，修字后过期强调自动清除。"""
        with workspace():
            from revisions import ReviseInput, edit_parts
            from speech import edit_lines

            tracks, lines = sample_tracks()
            before = copy.deepcopy(tracks)
            edit_parts(tracks, ReviseInput.model_validate({
                "updateShots": [{"id": "shot-3", "look": {"zoomPercent": 130, "warmth": 12}}],
                "updateSubtitles": [{"id": "text-4", "appearance": {"highlight": "重", "position": "top"}}],
            }), {}, {})
            for key in ("effects", "voiceover", "decorations", "sound"):
                self.assertEqual(tracks[key], before[key])
            self.assertEqual(tracks["video"][:2], before["video"][:2])
            self.assertEqual(tracks["subtitles"][:3], before["subtitles"][:3])
            lines[3]["text"] = "欢迎来店"
            edited = edit_lines(tracks, lines)
            self.assertEqual(edited["subtitles"][3]["appearance"], {"position": "top"})
            edit_parts(edited, ReviseInput.model_validate({"deleteRanges": [{"startMs": 3800, "endMs": 4000}]}), {}, {})
            self.assertEqual([shot.get("look") for shot in edited["video"]],
                             [None, None, tracks["video"][2]["look"], tracks["video"][2]["look"]])
            edit_parts(tracks, ReviseInput.model_validate({
                "updateShots": [{"id": "shot-3", "resetStyle": True}],
                "updateSubtitles": [{"id": "text-4", "resetStyle": True}],
            }), {}, {})
            self.assertEqual(tracks, before)
            for patch in (
                {"updateShots": [{"id": "shot-1", "look": {"filter": "null"}}]},
                {"updateShots": [{"id": "shot-2", "look": {"focusX": -1}}]},
                {"updateShots": [{"id": "shot-3", "look": {"zoomPercent": 400}}]},
                {"updateShots": [{"id": "shot-4", "look": {"contrast": 12}}]},
                {"updateShots": [{"id": "shot-2"}]},
                {"updateSubtitles": [{"id": "text-1", "appearance": {"highlight": "不存在"}}]},
                {"updateSubtitles": [{"id": "text-2", "appearance": {"color": "#00000000"}}]},
                {"updateSubtitles": [{"id": "text-1"}]},
            ):
                with self.subTest(patch=patch), self.assertRaises(ValueError):
                    edit_parts(copy.deepcopy(before), ReviseInput.model_validate(patch), {}, {})

    def test_mcp_render(self) -> None:
        """在离线 MCP 中从同一素材截取左右侧，独立调色和字幕高亮在输出中可验证。"""
        with workspace() as cfg:
            asyncio.run(self.exercise(cfg))

    async def exercise(self, cfg: Settings) -> None:
        """通过生产的工具注册、权限映射和实际视频解码验证。"""
        import av
        from langchain.tools import ToolRuntime
        import numpy as np
        from PIL import Image
        from revisions import StudioStore
        from studio import SESSION, connect, delivery, latest, private_server

        for model in (cfg.llm, cfg.vlm):
            model.api_key = "unused"
            model.base_url = "http://127.0.0.1:9"
            model.model = "offline"
        root = Path.cwd()
        chart = Image.new("RGB", (480, 240), (190, 20, 20))
        chart.paste((20, 20, 190), (240, 0, 480, 240))
        chart.save("chart.png")
        Image.new("RGB", (160, 320), (90, 90, 90)).save("gray.png")
        Image.new("RGBA", (40, 40), (0, 240, 50, 255)).save("logo.png")
        subprocess.run([
            "ffmpeg", "-nostdin", "-v", "error", "-loop", "1", "-i", "chart.png", "-f", "lavfi", "-i",
            "sine=frequency=425:duration=1", "-t", "1", "-r", "20", "-pix_fmt", "yuv420p", "chart.mp4",
        ], check=True)
        logo = "photo_10000000-1000-4000-8000-000000000001"
        job = {"assets": [
            {"id": "a", "name": "色卡", "path": str(root / "chart.mp4")},
            {"id": "b", "name": "灰卡", "path": str(root / "gray.png")},
            {"id": logo, "name": "标识", "path": str(root / "logo.png"), "logo": True},
        ]}
        sources = stage_files(job, root)
        first = root / "first"
        store = StudioStore(first, SESSION, job, sources)
        async with private_server(cfg):
            _, context = await connect(cfg, store)

            async def invoke(name: str, **kwargs: Any) -> None:
                """使用真实工具契约，每次都必须产生新版工具回执。"""
                runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                      tool_call_id=name, store=store)
                tool = context.node_manager.get_tool(name)
                prior = store.get_latest_meta(session_id=SESSION, node_id=name)
                result = await tool.arun({"runtime": runtime, **kwargs})
                current = store.get_latest_meta(session_id=SESSION, node_id=name)
                self.assertTrue(current and current != prior, str(result)[:1500])

            await invoke("load_media")
            shot = {"source": "m1.mp4", "startMs": 0, "endMs": 500}
            await invoke("revise_timeline", video=[shot, shot, {"source": "m2.png", "durationMs": 500}, shot],
                         subtitles=[{"text": "到店99元", "startMs": 0, "endMs": 500}],
                         decorations=[{"assetId": logo, "xPercent": 25, "yPercent": 75, "opacityPercent": 90}])
            await invoke("render_video", output_max_dimension_px=360, aspect_ratio="1:1")
            _, original, baseline = delivery(latest(store, "render_video"), "", sources)
            await invoke("revise_timeline", revision=1, updateShots=[
                {"id": "shot-1", "look": {"fit": "cover", "focusX": 0}},
                {"id": "shot-2", "look": {"fit": "cover", "focusX": 100, "zoomPercent": 125}},
                {"id": "shot-3", "look": {"brightness": 30, "warmth": 40, "contrast": 10, "saturation": 5}},
            ], updateSubtitles=[{"id": "text-1", "appearance": {
                "position": "top", "size": 90, "highlight": "99", "highlightColor": "#00FF00", "color": "#FFFFFF",
            }}])
            await invoke("render_video", output_max_dimension_px=360, aspect_ratio="1:1")
            result, snapshot, video = delivery(latest(store, "render_video"), "", sources)
            self.assertEqual([(fx["targetId"], fx["kind"]) for fx in result["effects"]], [
                ("shot-1", "framing"), ("shot-2", "framing"), ("shot-3", "tone"), ("text-1", "caption_style"),
            ])
            self.assertEqual(snapshot["tracks"]["effects"], [])
            self.assertEqual(result["logoId"], logo)
            self.assertEqual(snapshot["tracks"]["decorations"], original["tracks"]["decorations"])
            self.assertEqual(snapshot["tracks"]["decorations"][0]["opacityPercent"], 90)
            audio = [subprocess.check_output([
                "ffmpeg", "-nostdin", "-v", "error", "-i", str(path), "-map", "0:a", "-f", "s16le", "-",
            ]) for path in (baseline, video)]
            self.assertTrue(audio[0])
            self.assertEqual(audio[0], audio[1])
            save_json(first / "snapshot.json", snapshot)
            with av.open(str(video)) as movie:
                self.assertTrue(movie.streams.audio)
                frames = [frame.to_ndarray(format="rgb24") for frame in movie.decode(video=0)]
            red, blue, warm, intact = [frames[int(len(frames) * n / 8)] for n in (1, 3, 5, 7)]
            self.assertGreater(red[180, 330, 0], 150)
            self.assertGreater(blue[180, 30, 2], 150)
            self.assertGreater(warm[180, 180, 0], 130)
            self.assertGreater(warm[180, 180, 1], 105)
            self.assertLess(warm[180, 180, 2], 110)
            self.assertLess(warm[180, 20].max(), 8)
            self.assertGreater(intact[180, 30, 0], 150)
            self.assertGreater(intact[180, 330, 2], 150)
            self.assertLess(intact[20].max(), 8)
            self.assertGreater(np.count_nonzero((red[:120, :, 1] > 180) & (red[:120, :, 0] < 80)), 25)
            self.assertGreater(np.count_nonzero(red[:120].min(axis=2) > 180), 25)
            self.assertLess(red[120:235, :, 1].max(), 80)
            for image in (red, blue, warm, intact):
                self.assertGreater(image[260, 100, 1], 195)
                self.assertLess(image[260, 100, 1], 235)

            store = StudioStore(root / "second", SESSION, {**job, "baseDir": str(first), "baseVersion": 1}, sources)
            await invoke("load_media")
            await invoke("revise_timeline", updateShots=[{"id": "shot-1", "look": {"brightness": 6}}],
                         updateSubtitles=[{"id": "text-1", "text": "欢迎光临"}])
            tracks = store.current_tracks()
            self.assertEqual(tracks["video"][0]["look"], {"fit": "cover", "focusX": 0, "brightness": 6})
            self.assertEqual(tracks["video"][1]["look"], snapshot["tracks"]["video"][1]["look"])
            self.assertEqual(tracks["subtitles"][0]["appearance"],
                             {"position": "top", "size": 90, "color": "#FFFFFF"})


if __name__ == "__main__":
    unittest.main()
