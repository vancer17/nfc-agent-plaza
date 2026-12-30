"""离线执行 C1 原生工具、跨进程等价的快照恢复和真实渲染。使用安装脚本创建的 Python 运行。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys
from typing import Any, TYPE_CHECKING
import unittest

sys.dont_write_bytecode = True
from run import save_json, stage_files, workspace

if TYPE_CHECKING:
    from open_storyline.config import Settings

MEDIA = Path(__file__).resolve().parents[2] / "public/a2"


class StudioTests(unittest.TestCase):
    """不调用模型，使用官方 MCP 工具及导出的实际视频验收修改能力。"""

    def test_revision_roundtrip(self) -> None:
        """两段公开原片剪成一份短稿，重开后只改字幕。"""
        with workspace() as cfg:
            asyncio.run(self.exercise(cfg))

    async def exercise(self, cfg: Settings) -> None:
        """用私有套接字复用生产工具，离线端点不可访问，执行中无需凭据。"""
        import av
        from langchain.tools import ToolRuntime
        from revisions import StudioStore
        from studio import SESSION, connect, delivery, latest, private_server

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

            async def invoke(name: str, **kwargs: Any) -> None:
                """直接驱动已注册工具。输入仍需经过生产参数校验与依赖注入。"""
                runtime = ToolRuntime(state={}, context=context, config={}, stream_writer=print,
                                      tool_call_id=name, store=store)
                tool = context.node_manager.get_tool(name)
                result = await tool.arun({"runtime": runtime, **kwargs})
                self.assertTrue(latest(store, name), str(result)[:1200])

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


if __name__ == "__main__":
    unittest.main()
