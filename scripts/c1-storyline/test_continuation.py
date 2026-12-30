"""C1 连续创作离线回放。三轮均走生产 create 和原生 MCP，用公开样片验证跨工作区续作和真实渲染。"""

from __future__ import annotations

import asyncio
from contextlib import nullcontext
import json
from pathlib import Path
import tempfile
from typing import Any
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, BaseMessage, HumanMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_openai import ChatOpenAI

from run import stage_files, workspace
from test_conversation import SAMPLE

Data = dict[str, Any]
Step = str | tuple[str, Data]


class ContinuationTests(unittest.TestCase):
    """使用同一创作目标验证自然语言指代、失败纠错、跨轮恢复和最终交付。"""

    def test_continue_selected_idea(self) -> None:
        """沿用第二轮选出的中间镜头及原字幕，第三轮修正工具参数后成功出片。"""
        question = "我想给门店拍一条短片，先帮我想两个方向。"
        ideas = "方向一「辣引子」，用一句带辣味的问题开场。方向二「窗边慢时光」，用舒缓的节奏讲午后。"
        choice = "用辣引子吧"
        note = "沿用辣引子的提问式开场，保留一个镜头，让观众先看清画面。"
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            first = self.turn(root / "ideas", question, [], [ideas])
            self.assertEqual(first, {"reply": ideas})
            history: list[Data] = [{"prompt": question, "reply": first["reply"]}]
            failed = root / "failed"
            second = self.turn(failed, choice, history, [
                ("load_media", {}), ("split_shots", {"mode": "auto"}), ("understand_clips", {}),
                ("filter_clips", {"user_request": "选中间的细节镜头"}), ("group_clips", {"mode": "default"}),
                ("generate_script", {"user_request": "按辣引子写一句开场字幕"}),
                ("plan_timeline_pro", {}), "编排没有完成。",
                ("plan_timeline_pro", {"use_beats": False}), "仍未完成。",
            ], fail_plan=True)
            self.assertEqual(second, {"failure": {"stage": "plan_timeline_pro", "reason": "execution"}})
            checkpoint = failed / "checkpoint.json"
            nodes = json.loads(checkpoint.read_text())["nodes"]
            self.assertEqual(nodes["filter_clips"]["selected"], ["clip_0002"])
            subtitle = nodes["generate_script"]["group_scripts"][0]["raw_text"]
            self.assertEqual(subtitle, "今天想来点辣吗")
            history.append({"prompt": choice, "reply": "上次未交付新稿，时间线编排失败。", "context": {"status": "failed"}})
            third = self.turn(root / "resume", "继续", history, [
                ("compute_python", {"code": "import json\nd = json.load(open('/input/analysis.json'))\n"
                                             "print(d['selected'][0], d['selectedVideoMs'], d['script'][0]['raw_text'])"}),
                ("plan_timeline_pro", {"unused": True}), ("plan_timeline_pro", {"use_beats": False}),
                ("render_video", {"output_max_dimension_px": 360}), note,
            ], resume=checkpoint)
            self.assertEqual(third["creativeNote"], note)
            self.assertAlmostEqual(third["durationMs"], 4000, delta=80)
            self.assertEqual([line["text"] for line in third["subtitles"]], [subtitle])
            self.assertEqual([(clip["assetId"], clip["sourceStartMs"]) for clip in third["clips"]], [("sample", 4000)])

    def turn(self, out: Path, prompt: str, history: list[Data], steps: list[Step], *,
             fail_plan: bool = False, resume: Path | None = None) -> Data:
        """每轮启用全新的隔离目录，传递对话与获准的进度文件。只在第二轮模拟两次编排故障。"""
        out.mkdir()
        job: Data = {"outputDir": str(out), "prompt": prompt, "history": history, "checkpointKey": "a" * 64,
                     "assets": [{"id": "sample", "name": "公开样片", "path": str(SAMPLE)}]}
        if resume:
            job["resumeCheckpoint"] = str(resume)
        index = 0

        async def answer(llm: ChatOpenAI, messages: list[BaseMessage], **kwargs: Any) -> ChatResult:
            """逐次校验模型实际收到的对话和工具反馈，只允许本轮脚本中指定的原生工具。"""
            nonlocal index
            self.assertLess(index, len(steps))
            if index == 0:
                self.assertIsInstance(messages[-1], HumanMessage)
                self.assertEqual(json.loads(messages[-1].content)["本次要求"], prompt)
                for i, prior in enumerate(history):
                    user, reply = messages[2 * i + 1:2 * i + 3]
                    self.assertIsInstance(user, HumanMessage)
                    self.assertIn(prior["prompt"], user.content)
                    self.assertIsInstance(reply, AIMessage)
                    self.assertEqual(reply.content, prior["reply"])
                if resume:
                    self.assertEqual(json.loads(messages[-3].content)["当时的选择"]["status"], "failed")
                    self.assertIn("generate_script", str(messages))
                    self.assertNotIn("今天想来点辣吗", str(messages))
                    selection = json.loads(messages[-1].content)["上次未交付的创作选择"]
                    self.assertEqual(selection["上次自动筛选的原视频共秒数（非用户要求）"], 4)
                    self.assertEqual(selection["原片可用视频共秒数"], 12)
                    self.assertEqual(selection["完整原片按时间排列（前16段，相邻片段可连用）"][0],
                                     {"source": "m1.mp4", "startMs": 0, "endMs": 4000, "画面": "窗边全景"})
            else:
                self.assertIsInstance(messages[-1], ToolMessage)
                if fail_plan and isinstance(steps[index - 1], str):
                    self.assertIn("本轮尚未交付视频", messages[0].content)
                if resume and index == 1:
                    self.assertIn("clip_0002 4000 今天想来点辣吗", messages[-1].content)
                if resume and index == 2:
                    self.assertIn("不支持的工具参数", messages[-1].content)
                if resume and index == 3:
                    self.assertIn("实际总长 4 秒", messages[-1].content)
                    self.assertIn("4–8 秒，画面细节", messages[-1].content)
                    self.assertNotIn("窗边全景", messages[-1].content)
            step = steps[index]
            index += 1
            if isinstance(step, str):
                response = AIMessage(content=step)
            else:
                node, args = step
                names = [item["function"]["name"] for item in kwargs["tools"]]
                name = next(name for name in names if name.endswith(node))
                response = AIMessage(content="", tool_calls=[{"name": name, "args": args, "id": f"step-{index}"}])
            return ChatResult(generations=[ChatGeneration(message=response)])

        with workspace() as cfg:
            from open_storyline.mcp.sampling_requester import SamplingLLMClient
            from studio import StudioPlan, create

            for model in (cfg.llm, cfg.vlm):
                model.api_key, model.model, model.base_url = "unused", "offline", "http://127.0.0.1:9"
            samples = [
                '{"caption":"窗边全景"}', '{"caption":"画面细节"}', '{"caption":"回到窗边"}', "午后",
                '{"results":[{"clip_id":"clip_0002","keep":true}]}',
                '{"group_0001":"今天想来点辣吗"}',
            ] if fail_plan else []
            fault = patch.object(StudioPlan, "process", side_effect=ValueError("模拟编排中断")) if fail_plan else nullcontext()
            with (patch.object(ChatOpenAI, "_should_stream", return_value=False),
                  patch.object(ChatOpenAI, "_agenerate", answer),
                  patch.object(SamplingLLMClient, "complete", side_effect=samples) as sampler, fault as plan):
                result, snapshot, video = asyncio.run(create(cfg, job, stage_files(job, Path.cwd())))
                self.assertEqual(index, len(steps))
                self.assertEqual(sampler.await_count, len(samples))
                if fail_plan:
                    self.assertEqual(plan.await_count, 2)
                if resume:
                    self.assertTrue(video and video.is_file() and video.stat().st_size)
                    self.assertTrue(snapshot)
                else:
                    self.assertIsNone(video)
                    self.assertIsNone(snapshot)
                return result


if __name__ == "__main__":
    unittest.main()
