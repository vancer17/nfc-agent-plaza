"""C1 计算交付验收。真实隔离计算、MCP 和混音渲染，仅使用合成图、噪声与公开静音镜头。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import subprocess
import tempfile
from typing import Any
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_openai import ChatOpenAI
import numpy as np
from PIL import Image

from computation import compute, read_output
from outputs import HEADER, RawMedia
from run import stage_files, workspace

SAMPLE = Path(__file__).resolve().parents[2] / "public/a2/window-lunch.mp4"
STAMP = 'deliver("角标", Image.new("RGBA", (64,64), (80,220,220,90)))'
NOISE = 'import numpy as np\ndeliver("纸声", np.random.default_rng(2).integers(-3000,3000,12000,dtype="<i2"), rate=24000)'
MOVIE = 'deliver("色转场", [Image.new("RGB",(160,90),(idx*10,30,90)) for idx in range(12)], fps=12)'


class OutputTests(unittest.TestCase):
    """守住只读边界和媒体容量，生成候选和入片各自可独立验收。"""

    def test_reject_bad_output(self) -> None:
        """目录、超大尺寸、短帧、时长与只读要求均由可信进程核查。"""
        for tag, w, h, rate, size, name in (
            (b"D", 1, 1, 0, 4, b"../a"), (b"V", 16, 16, 0, 768, b"video"),
            (b"I", 50000, 50000, 0, 5000, b"image"), (b"A", 0, 0, 24000, 48001, b"bad"),
            (b"A", 0, 0, 8000, 256000, b"long"), (b"D", 4, 4, 0, 1, b"short"),
        ):
            with self.assertRaises(ValueError):
                read_output(bytes(5) + HEADER.pack(tag, w, h, rate, size, len(name)) + name + bytes(size), [])
        with self.assertRaisesRegex(ValueError, "只读"):
            asyncio.run(compute(STAMP, {}))
        accepted = []

        def publish(item: RawMedia) -> str:
            """模拟宿主接收，失败时不能产生任何回执。"""
            accepted.append(item)
            return "已保存"

        with self.assertRaisesRegex(ValueError, "每次计算"):
            asyncio.run(compute(STAMP + "\n" + STAMP, {}, publish))
        text, _ = asyncio.run(compute(STAMP + "\nraise ValueError()", {}, publish))
        self.assertIn("执行失败", text)
        self.assertFalse(accepted)

    def test_candidate_and_render(self) -> None:
        """模型在同一轮制作三类素材，先读取上次交付的原始透明度，再写入独立轨并渲染。"""
        with tempfile.TemporaryDirectory() as output:
            for should_render in (False, True):
                self.run_job(Path(output), should_render)

    def run_job(self, output: Path, render: bool) -> None:
        """使用真实 MCP 回执中的随机标识，杜绝用历史 ID 或假路径拼出测试成片。"""
        items: list[dict[str, Any]] = []
        calls = [("compute_python", {"code": STAMP})]
        if render:
            calls.extend([("compute_python", {"code": NOISE}), ("compute_python", {"code": MOVIE}),
                          ("load_media", {}), ("revise_timeline", {}), ("render_video", {"output_max_dimension_px": 360})])
        step = 0

        async def answer(llm: ChatOpenAI, messages: list[Any], **kwargs: Any) -> ChatResult:
            """替换模型网络，保留完整的工具调用、像素校验与成片交付。"""
            nonlocal step
            if isinstance(messages[-1], ToolMessage):
                self.assertEqual(messages[-1].status, "success", str(messages[-1]))
                if calls[step-1][0] == "compute_python":
                    text = messages[-1].content
                    self.assertIn("候选已制作", text)
                    items.append(json.loads(text[text.index("{"):]))
            if step == len(calls):
                msg = AIMessage(content="请查看。")
            else:
                name, args = calls[step]
                if step == 1:
                    args["code"] = f"assert Image.open('/input/{items[0]['file']}').getpixel((0,0))[3]==90\n" + NOISE
                if name == "revise_timeline":
                    args = {
                        "video": [{"source": items[2]["file"]}],
                        "decorations": [{"assetId": items[0]["id"]}],
                        "audioEffects": [{"assetId": items[1]["id"], "startMs": 200, "gainPercent": 90, "fadeInMs": 30}],
                    }
                tool = next(t["function"]["name"] for t in kwargs["tools"] if t["function"]["name"].endswith(name))
                msg = AIMessage(content="", tool_calls=[{"name":tool, "args":args, "id":f"call-{step}"}])
                step += 1
            return ChatResult(generations=[ChatGeneration(message=msg)])

        with (workspace() as cfg, patch.object(ChatOpenAI, "_should_stream", return_value=False),
              patch.object(ChatOpenAI, "_agenerate", answer)):
            from studio import create
            from revisions import delete_ranges
            for model in (cfg.llm, cfg.vlm):
                model.api_key, model.model, model.base_url = "unused", "offline", "http://127.0.0.1:9"
            job = {"outputDir": str(output), "assets": [{"id": "sample", "path": str(SAMPLE), "name":"公开素材"}],
                   "prompt":"制作角标、音效与转场" if render else "先给我看角标"}
            result, snapshot, video = asyncio.run(create(cfg, job, stage_files(job, Path.cwd())))
            ids = [item["id"] for item in result["candidates"]]
            self.assertEqual(ids, [item["id"] for item in items])
            with Image.open(output / "generated" / (ids[0]+".png")) as stamp:
                self.assertEqual(stamp.getpixel((0,0))[3], 90)
            if not render:
                self.assertIsNone(video)
                self.assertIsNone(snapshot)
                return
            assert video and snapshot
            self.assertEqual(result["computedIds"], sorted(ids))
            self.assertNotIn(str(output), json.dumps(snapshot))
            pcm = subprocess.check_output(["ffmpeg", "-v", "error", "-i", str(video), "-vn", "-ac", "1",
                                          "-ar", "24000", "-f", "s16le", "-"], timeout=10)
            signal = np.abs(np.frombuffer(pcm, dtype="<i2"))
            self.assertGreater(signal[8000:14000].mean(), 200)
            self.assertLess(signal[:3600].mean(), 10)
            self.assertLess(signal[19200:].mean(), 10)
            tracks = snapshot["tracks"]
            delete_ranges(tracks, [(0, 300)])
            self.assertEqual(tracks["audioEffects"][0]["source_window"], {"start":100, "end":500})
            self.assertEqual(tracks["audioEffects"][0]["timeline_window"], {"start":0, "end":400})


if __name__ == "__main__":
    unittest.main()
