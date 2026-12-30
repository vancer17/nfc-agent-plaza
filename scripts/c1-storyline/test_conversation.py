"""C1 对话与视频交付边界。使用公开样片、原生 MCP 节点和离线模型回放，不调用外部服务。"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import sys
from typing import Any
import unittest
from unittest.mock import patch

from langchain_core.messages import AIMessage, HumanMessage, SystemMessage, ToolMessage
from langchain_core.outputs import ChatGeneration, ChatResult
from langchain_openai import ChatOpenAI

sys.dont_write_bytecode = True
from run import stage_files, workspace

SAMPLE = Path(__file__).resolve().parents[2] / "public/a2/window-lunch.mp4"


class ConversationTests(unittest.TestCase):
    """只有当前轮有效的时间线可补渲染。先前的选择、文字结果和失效操作不能冒充视频。"""

    def test_focused_revision(self) -> None:
        """有选区的续作仍可分析、改稿和报价，不误触整片自动规划。"""
        async def tools(cfg: Any) -> set[str]:
            """用真实的 MCP 注册结果验证选区和只读模式的优先级。"""
            from studio import server_for

            job = {"reference": "{}", "baseDir": "/base"}
            sources = {"m1.mp4": {"id": "sample", "name": "短片"}}
            focused = await server_for(cfg, job, sources)
            review = await server_for(cfg, {**job, "readOnly": True}, sources)
            self.assertFalse({"revise_timeline", "propose_media"} & {t.name for t in await review.list_tools()})
            return {t.name for t in await focused.list_tools()}

        with workspace() as cfg:
            self.assertEqual(asyncio.run(tools(cfg)), {
                "load_media", "compute_python", "revise_timeline", "propose_media", "render_video",
            })

    def test_current_tool_scope(self) -> None:
        """逐轮核对注册、提示与运行时可用性，低额度和只读请求不会得到不可执行的示例。"""
        async def check(cfg: Any) -> None:
            """在同一个服务配置下反复变更权限，确保上一轮工具不会残留。"""
            from studio import SESSION, StudioStore, messages_for, server_for

            for i, (flags, media, offers, deliver) in enumerate([
                ({}, True, ["music", "effect"], True),
                ({"readOnly": True}, True, [], False),
                ({"publish": True}, True, [], False),
                ({"variant": {"creative": True}}, True, [], True),
                ({"approved": {"assetId": "g-original"}}, True, [], True),
                ({"capabilities": []}, True, [], True),
                ({"outputLimit": 0}, False, ["music"], False),
            ]):
                sources = {"m1.mp4": {"id": "sample", "name": "短片"}} if media else {}
                job = {"prompt": "看看", "capabilities": ["music", "effect"], "outputDir": str(Path.cwd()), **flags}
                store = StudioStore(Path.cwd() / str(i), SESSION, job, sources)
                server = await server_for(cfg, job, sources, store)
                tools = {t.name: t.description for t in await server.list_tools()}
                self.assertEqual("propose_media" in tools, bool(offers))
                self.assertEqual("deliver(" in tools["compute_python"], deliver)
                self.assertEqual(store.capabilities, offers)
                messages = messages_for(job, sources, store)
                self.assertEqual(json.loads(messages[-1].content)["可报价的生成类型"], offers)
                for param in ("previewOnly", "updateShots", "rgba", "deliver("):
                    self.assertNotIn(param, messages[0].content)
                if not media or flags.get("readOnly") or flags.get("publish"):
                    self.assertNotIn("render_video", tools)

        with workspace() as cfg:
            asyncio.run(check(cfg))

    def replay(self, calls: list[tuple[str, dict[str, Any]]], final: str | list[Any],
               expected: dict[int, str] | None = None, repair_at: int | None = None,
               drop_repair: bool = False, first_batch: int = 1) -> tuple[dict[str, Any], bool]:
        """按序回放模型请求，实际运行每个节点。若产品在最后一条回复后又唤起模型，测试直接失败。"""
        questions = {"previewVersion": 3, "reference": {"id": "shot-2", "kind": "clip", "version": 3}}
        job = {
            "history": [{"prompt": "这一段怎么样？", "reply": "可以缩短。", "context": questions}],
            "prompt": "按上次的建议继续。", "assets": [{"id": "sample", "name": "短片", "path": str(SAMPLE)}],
        }
        step = 0

        async def answer(llm: ChatOpenAI, messages: list[Any], **kwargs: Any) -> ChatResult:
            """只根据真实注册的工具名发起调用。保留原生模型消息、工具结果与成片校验。"""
            nonlocal step
            self.assertLessEqual(step, len(calls) + int(repair_at is not None))
            tools = [item["function"] for item in kwargs["tools"]]
            if step == 0:
                self.assertFalse(any("skill" in tool["name"].lower() for tool in tools))
                self.assertFalse(any("subtitle_imitation_skill" in tool["description"] for tool in tools))
                systems = [msg for msg in messages if isinstance(msg, SystemMessage)]
                self.assertEqual(len(systems), 1)
                self.assertNotIn("等待用户确认", systems[0].content)
                self.assertNotIn("shot-2", systems[0].content)
                prior = next(msg for msg in messages if isinstance(msg, HumanMessage))
                self.assertEqual(json.loads(prior.content)["当时的选择"], questions)
            else:
                self.assertIsInstance(messages[-1], ToolMessage)
                if expected and step in expected:
                    self.assertIn(expected[step], messages[-1].content)
                if step == repair_at:
                    self.assertNotIn("本轮尚未交付视频", messages[0].content)
                    step += 1
                    return ChatResult(generations=[ChatGeneration(message=AIMessage(content=final))])
                if step == (repair_at or -2) + 1:
                    self.assertIn("本轮尚未交付视频", messages[0].content)
                    if drop_repair:
                        step += 1
                        raise ConnectionError("模拟纠正时断开")
                if messages[-1].status == "error":
                    self.assertTrue(messages[-1].additional_kwargs["isError"])
            index = step - int(repair_at is not None and step > repair_at)
            if index < len(calls):
                group = calls[:first_batch] if not step else [calls[index]]
                requested = []
                for offset, (node, args) in enumerate(group):
                    name = next(tool["name"] for tool in tools if tool["name"].endswith(node))
                    requested.append({"name": name, "args": args, "id": f"step-{step + offset}"})
                step += len(group) - 1
                response = AIMessage(content="", tool_calls=requested)
            else:
                response = AIMessage(content=final)
            step += 1
            return ChatResult(generations=[ChatGeneration(message=response)])

        with (workspace() as cfg, patch.object(ChatOpenAI, "_should_stream", return_value=False),
              patch.object(ChatOpenAI, "_agenerate", answer)):
            from studio import create

            for model in (cfg.llm, cfg.vlm):
                model.api_key, model.model, model.base_url = "unused", "offline", "http://127.0.0.1:9"
            result, snapshot, video = asyncio.run(create(cfg, job, stage_files(job, Path.cwd())))
            self.assertEqual(step, len(calls) + 1 + int(repair_at is not None))
            self.assertEqual(bool(snapshot), bool(video and video.is_file()))
            return result, bool(video)

    def test_dependent_tool_batch(self) -> None:
        """模型同一条回复请求多步时，在同一原生工作区按发出顺序完成，下一步能看到已更新的依赖。"""
        result, video = self.replay([
            ("load_media", {}), ("split_shots", {"mode": "default"}),
            ("understand_clips", {"mode": "default"}), ("filter_clips", {"mode": "default"}),
            ("group_clips", {"mode": "default"}), ("generate_script", {"mode": "default"}),
            ("plan_timeline_pro", {"use_beats": False}), ("render_video", {"output_max_dimension_px": 360}),
        ], "原片全长", {7: "时间线已更新"}, first_batch=7)
        self.assertTrue(video)
        self.assertAlmostEqual(result["durationMs"], 12000, delta=80)

    def test_copy_only(self) -> None:
        """选镜、分组和写稿后交付模型文字，不能因为处理了素材就丢弃有效答案。"""
        text = "第一版从顾客的视角开场。第二版用店主自述。第三版以提问开头。"
        result, video = self.replay([
            ("load_media", {}), ("split_shots", {"mode": "default"}),
            ("understand_clips", {"mode": "default"}), ("filter_clips", {"mode": "default"}),
            ("group_clips", {"mode": "default"}), ("generate_script", {"mode": "default"}),
        ], text)
        self.assertFalse(video)
        self.assertEqual(result, {"reply": text})

    def test_automatic_scenes(self) -> None:
        """真实镜头检测、分组、编排与渲染保留同一原片的三个时间区间。"""
        result, video = self.replay([
            ("load_media", {}), ("split_shots", {"mode": "auto"}),
            ("understand_clips", {"mode": "default"}), ("filter_clips", {"mode": "default"}),
            ("group_clips", {"mode": "default"}), ("generate_script", {"mode": "default"}),
            ("plan_timeline_pro", {"use_beats": False}), ("render_video", {"output_max_dimension_px": 360}),
        ], [{"type": "reasoning", "text": "内部思考"}, {"type": "text", "text": "先给一个全景。"},
            {"type": "text", "text": "再切到细节。 /tmp/private/output.mp4"}])
        self.assertTrue(video)
        self.assertEqual(result["creativeNote"], "先给一个全景。\n再切到细节。")
        self.assertEqual([item["sourceStartMs"] for item in result["clips"]], [0, 4000, 8000])
        self.assertEqual({item["assetId"] for item in result["clips"]}, {"sample"})

    def test_finish_valid_timeline(self) -> None:
        """成功生成时间线后遗漏导出，允许一次受控补交，不让模型重新规划或重复报价。"""
        result, video = self.replay([
            ("load_media", {}), ("revise_timeline", {"video": [{"source": "m1.mp4", "endMs": 500}]}),
        ], "剪辑已安排。")
        self.assertEqual(result["creativeNote"], "剪辑已安排。")
        self.assertTrue(video)
        self.assertAlmostEqual(result["durationMs"], 500, delta=80)

    def test_revision_feedback(self) -> None:
        """模型能收到冲突回执、通过沙箱读取最新草稿，并在新修订号上继续。"""
        code = """import json
d = json.load(open('/input/draft.json'))
print(d['revision'], d['durationMs'], d['subtitles'][0]['text'])
"""
        result, video = self.replay([
            ("load_media", {}),
            ("revise_timeline", {"video": [{"source": "m1.mp4", "endMs": 1000}], "subtitles": [
                {"startMs": 0, "endMs": 500, "text": "甲"}, {"startMs": 500, "endMs": 1000, "text": "乙"}]}),
            ("revise_timeline", {"revision": 1, "deleteRanges": [{"startMs": 0, "endMs": 500}]}),
            ("revise_timeline", {"revision": 1, "updateSubtitles": [{"id": "text-1", "text": "错"}]}),
            ("compute_python", {"code": code}),
            ("revise_timeline", {"revision": 2, "updateSubtitles": [{"id": "text-1", "text": "乙改"}]}),
        ], "修改完成。", {2: "revision=1", 3: "revision=2", 4: "修订号不匹配", 5: "2 500 乙", 6: "revision=3"})
        self.assertTrue(video)
        self.assertEqual([item["text"] for item in result["subtitles"]], ["乙改"])

    def test_unavailable_music(self) -> None:
        """不存在的配乐不能写入。允许纠正后沿用原片声音，不发起额外生成。"""
        result, video = self.replay([
            ("load_media", {}), ("revise_timeline", {"video": [{"source": "m1.mp4", "endMs": 500}]}),
            ("revise_timeline", {"revision": 1, "sound": {"musicId": "music_unknown"}}),
            ("render_video", {"output_max_dimension_px": 360}),
        ], "保留原片声音", {3: "没有可用曲目时省略此项"})
        self.assertTrue(video)
        self.assertFalse(result.get("proposal"))

    def test_repeated_source(self) -> None:
        """相邻原片区间的实际重叠可供助手核对，有意的重复画面仍能导出。"""
        result, video = self.replay([
            ("load_media", {}), ("revise_timeline", {"video": [
                {"source": "m1.mp4", "endMs": 500}, {"source": "m1.mp4", "startMs": 300, "endMs": 800},
            ]}), ("render_video", {"output_max_dimension_px": 360}),
        ], "重复回看", {2: "重复取用了同一原片的 0.2 秒"})
        self.assertTrue(video)
        self.assertAlmostEqual(result["durationMs"], 1000, delta=80)

    def test_new_shot_style(self) -> None:
        """空稿可在首次排镜时一并设置新镜头构图。已有工作稿仍拒绝用旧编号和新轨道混写。"""
        patch = {"video": [{"source": "m1.mp4", "endMs": 500}],
                 "updateShots": [{"id": "shot-1", "look": {"zoomPercent": 110}}]}
        result, video = self.replay([
            ("load_media", {}), ("revise_timeline", patch), ("render_video", {"output_max_dimension_px": 360}),
        ], "镜头放大", {2: "zoomPercent"})
        self.assertTrue(video)
        self.assertEqual(result["clips"][0]["look"]["zoomPercent"], 110)
        result, video = self.replay([
            ("load_media", {}), ("revise_timeline", patch), ("revise_timeline", {"revision": 1, **patch}),
        ], "已修改", repair_at=3)
        self.assertFalse(video)
        self.assertEqual(result["failure"]["stage"], "revise_timeline")

    def test_invalid_revision(self) -> None:
        """最后一次编辑失败时，禁止退回上一次成功的时间线或把模型自报视为已导出。"""
        result, video = self.replay([
            ("load_media", {}), ("revise_timeline", {"video": [{"source": "m1.mp4", "endMs": 500}]}),
            ("revise_timeline", {"revision": 1, "video": [{"source": "absent.mp4"}]}),
        ], "已导出！", repair_at=3)
        self.assertFalse(video)
        self.assertEqual(result, {"failure": {"stage": "revise_timeline", "reason": "execution"}})

    def test_repair_once(self) -> None:
        """模型提前结束时继续同一次会话，先修正缺失的时间线，再正常交付。"""
        result, video = self.replay([
            ("load_media", {}), ("render_video", {}),
            ("revise_timeline", {"video": [{"source": "m1.mp4", "endMs": 500}]}),
            ("render_video", {"output_max_dimension_px": 360}),
        ], "已导出", repair_at=2)
        self.assertTrue(video)
        self.assertAlmostEqual(result["durationMs"], 500, delta=80)

    def test_invalid_values_then_render(self) -> None:
        """无效的嵌套特效、字体和颜色都要回到同一对话，工作稿仍可继续渲染。"""
        result, video = self.replay([
            ("load_media", {}),
            ("revise_timeline", {"video": [{"source": "m1.mp4", "endMs": 500}]}),
            ("revise_timeline", {"revision": 1, "effects": [{"kind": "blur", "targetId": "shot-1"}]}),
            ("render_video", {"typeface": "MissingFont"}),
            ("render_video", {"font_color": "#ffffff"}),
            ("render_video", {"typeface": "Noto", "font_color": [255, 255, 255, 255], "output_max_dimension_px": 360}),
        ], "已更正。", {3: "effects", 4: "typeface", 5: "font_color"})
        self.assertTrue(video)
        self.assertAlmostEqual(result["durationMs"], 500, delta=80)

    def test_invalid_value_in_repair(self) -> None:
        """用户原案例中的参数值错误不能覆盖已有失败或绕过有限纠错。"""
        result, video = self.replay([
            ("load_media", {}), ("revise_timeline", {"video": [{"source": "m1.mp4", "endMs": 500}]}),
            ("render_video", {"font_color": "#ffffff"}), ("render_video", {"typeface": "MissingFont"}),
        ], "已交付", {3: "font_color", 5: "typeface"}, repair_at=3)
        self.assertFalse(video)
        self.assertEqual(result, {"failure": {"stage": "render_video", "reason": "parameters"}})

    def test_interrupted_repair(self) -> None:
        """纠正时模型连接失败也要保留最初的参数错误。"""
        result, video = self.replay([
            ("load_media", {}), ("render_video", {"font_color": "#ffffff"}),
        ], "已完成", repair_at=2, drop_repair=True)
        self.assertFalse(video)
        self.assertEqual(result, {"failure": {"stage": "render_video", "reason": "parameters"}})

    def test_preflight_failure(self) -> None:
        """错误消息虽送达成功，仍应区分缺少依赖和未知参数，纠正期间禁止转为新报价。"""
        for node, args, reason in [("plan_timeline_pro", {"unused": "private"}, "parameters"),
                                   ("render_video", {}, "sequence")]:
            result, video = self.replay([
                ("load_media", {}), (node, args),
                ("propose_media", {"kind": "voice", "prompt": "未经授权的补救"}),
            ], "已交付", repair_at=2)
            self.assertFalse(video)
            self.assertEqual(result, {"failure": {"stage": node, "reason": reason}})


if __name__ == "__main__":
    unittest.main()
