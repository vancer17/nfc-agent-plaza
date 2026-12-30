"""C1 同稿多版离线验收。使用仓库公开样片和本地制作的透明标志。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys
from typing import TYPE_CHECKING
import unittest

import av
from PIL import Image

sys.dont_write_bytecode = True
from run import save_json, stage_files, workspace

if TYPE_CHECKING:
    from open_storyline.config import Settings

SAMPLE = Path(__file__).resolve().parents[2] / "public/a2/window-lunch.mp4"


class VariantsTests(unittest.TestCase):
    """固定母稿裁切、样式与真实标志授权。"""

    def test_variants(self) -> None:
        """三种画幅都从同一份快照重渲染，第三版不能继承第二版的样式。"""
        with workspace() as cfg:
            asyncio.run(self.render(cfg))

    async def render(self, cfg: Settings) -> None:
        """从真实文件获取宽高，验证不携带文件路径和上一版的音轨授权。"""
        from langchain.tools import ToolRuntime
        from revisions import StudioStore
        from studio import SESSION, connect, delivery, latest, private_server, server_for
        from variants import variant_request

        folder = Path.cwd()
        mark = folder / "logo.webp"
        Image.new("RGBA", (80, 80), (255, 0, 0, 220)).save(mark)
        original = {"id": "a0", "name": "原片", "path": str(SAMPLE)}
        logo = {"id": "photo_1", "name": "本店标志", "path": str(mark), "logo": True}
        job = {"assets": [original, logo], "baseDir": str(folder), "baseVersion": 2}
        sources = stage_files(job, folder)
        window = {"start": 0, "end": 900, "duration": 900}
        shot = {"assetId": "a0", "clip_id": "clip_0001", "kind": "video", "fps": 24, "size": [720, 1280],
                "playback_rate": 1, "source_window": window, "timeline_window": window}
        subtitles = [{"text": "新品上市", "timeline_window": window}]
        base = {"style": {"output_max_dimension_px": 360, "include_video_audio": True},
                "tracks": {"video": [shot], "subtitles": subtitles, "voiceover": [], "bgm": [],
                           "effects": [{"kind": "text_rise", "targetId": "text-1", "durationMs": 160}]}}
        save_json(folder / "snapshot.json", base)
        brand = {"typography": {"typeface": "NotoSerif", "font_color": [255, 230, 18, 255]},
                 "fadeMs": 260, "logo": {"position": "bottom_right", "tailMs": 420, "widthPercent": 20}}
        labeled = {"brand": brand, "logoId": logo["id"]}
        for ratio in ["16:9", "1:1", "9:16"]:
            variant = {"creative": False, "aspect": ratio, **(labeled if ratio == "1:1" else {})}
            result, draft, video = await variant_request(cfg, {**job, "variant": variant}, sources)
            with av.open(str(video)) as reader:
                frame = next(reader.decode(video=0))
                width, height = map(int, ratio.split(":"))
                self.assertLessEqual(abs(frame.width - frame.height * width / height), 2)
            self.assertEqual(draft["tracks"]["subtitles"], subtitles)
            self.assertEqual(draft["tracks"]["video"], [shot])
            self.assertEqual(draft["style"]["aspect_ratio"], ratio)
            self.assertNotIn(str(folder), json.dumps(draft))
            if ratio == "1:1":
                self.assertEqual(result["logoId"], logo["id"])
                self.assertEqual(draft["tracks"]["decorations"][0]["timeline_window"], {"start": 480, "end": 900})
                self.assertEqual(draft["style"]["typeface"], "NotoSerif")
                self.assertEqual(draft["tracks"]["effects"][-1]["kind"], "fade_out")
            else:
                self.assertNotIn("logoId", result)
                self.assertEqual(draft["style"]["typeface"], "Noto")
                self.assertEqual(draft["tracks"]["effects"], base["tracks"]["effects"])
            self.assertEqual(json.loads((folder / "snapshot.json").read_text()), base)

        with self.assertRaisesRegex(ValueError, "授权"):
            await variant_request(cfg, {**job, "variant": labeled, "assets": [original]}, sources)
        # 即使有明确创意要求，这一批次也不能启动新的付费生成。
        server = await server_for(cfg, {**job, "variant": {"creative": True}}, sources)
        tools = {tool.name for tool in await server.list_tools()}
        self.assertIn("render_video", tools)
        self.assertNotIn("propose_media", tools)
        # 通过真实 MCP 调用模拟助手改字，手工选定的画幅和风格优先于工具默认值。
        for model in (cfg.llm, cfg.vlm):
            model.api_key, model.model, model.base_url = "unused", "offline", "http://127.0.0.1:9"
        creative = {**job, "variant": {"creative": True, "aspect": "16:9", **labeled}}
        store = StudioStore(folder / "revision", SESSION, creative, sources)
        async with private_server(cfg, creative, sources):
            _, context = await connect(cfg, store)
            for name, args in (("load_media", {}),
                               ("revise_timeline", {"updateSubtitles": [{"id": "text-1", "text": "今日推荐"}]}),
                               ("render_video", {"aspect_ratio": "1:1", "change_settings": True})):
                runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                      tool_call_id=name, store=store)
                await context.node_manager.get_tool(name).arun({"runtime": runtime, **args})
        info, snapshot, _ = delivery(latest(store, "render_video"), "", sources)
        self.assertEqual(info["subtitles"][0]["text"], "今日推荐")
        self.assertEqual(snapshot["style"]["aspect_ratio"], "16:9")
        self.assertEqual(snapshot["style"]["typeface"], "NotoSerif")
        self.assertEqual(info["logoId"], logo["id"])


if __name__ == "__main__":
    unittest.main()
