"""C1 选镜与创作目标的离线契约测试，使用真实 FireRed 节点和内存采样回执，不访问外部模型。"""

from __future__ import annotations

import json
import unittest
from unittest.mock import AsyncMock

from run import workspace


class DirectionTests(unittest.IsolatedAsyncioTestCase):
    """验证请求实际传给各子节点的资料，及原生选镜、重试和脚本输出。"""

    async def test_clip_ranges_and_goal(self) -> None:
        """相同描述的长短片段应可区分，模型收到本轮方向，选镜结果按原编号供分组与写稿使用。"""
        with workspace() as cfg:
            from direction import StudioFilter, StudioGroup, StudioScript
            from open_storyline.nodes.node_state import NodeState
            from open_storyline.nodes.node_summary import NodeSummary

            goal = "先近景再全景，只用两个主体，保留原声，字幕简短。"
            samples = AsyncMock()
            samples.complete.side_effect = [
                '{"results":[{"clip_id":"a","keep":true},{"clip_id":"b","keep":true},{"clip_id":"c","keep":false}]}',
                '{"groups":[]}',
                '{"groups":[{"clip_ids":["b","b","c"],"summary":"近景"},{"clip_ids":["a"],"summary":"全景"}]}',
                '{"group_0001":"手心","group_0002":"远方"}',
            ]
            cfg.group_clips.max_parse_retries = 1
            state = NodeState("demo", "select", "zh", NodeSummary(), samples, None)
            shots = {"clips": [
                {"clip_id": key, "kind": "video", "path": "/private/unpublished.mp4",
                 "source_ref": {"media_id": "m1", "start": start, "end": end, "duration": end - start}}
                for key, start, end in (("a", 0, 1000), ("b", 1000, 11000))
            ] + [{"clip_id": "c", "kind": "image", "source_ref": {"media_id": "m2"}}]}
            analysis = {"overall": "手工", "clip_captions": [
                {"clip_id": key, "caption": "细节" if key != "c" else "封面"} for key in "abc"
            ]}
            filtered = await StudioFilter(cfg)(state, split_shots=shots, understand_clips=analysis, user_request=goal)
            selection = filtered["tool_excute_result"]
            self.assertEqual(selection["selected"], ["a", "b"])
            self.assertIn("a、b", filtered["summary"]["INFO_LLM"])
            clips = json.loads(samples.complete.await_args.kwargs["user_prompt"])["clips"]
            self.assertEqual([(c["media_id"], c["startMs"], c["endMs"], c["durationMs"]) for c in clips[:2]],
                             [("m1", 0, 1000, 1000), ("m1", 1000, 11000, 10000)])
            self.assertNotIn("durationMs", clips[2])
            self.assertEqual(clips[2]["caption"], "封面")

            grouped = await StudioGroup(cfg)(state, filter_clips=selection, user_request=goal)
            groups = grouped["tool_excute_result"]
            self.assertEqual([item["clip_ids"] for item in groups["groups"]], [["b"], ["a"]])
            written = await StudioScript(cfg)(state, split_shots=shots, understand_clips=analysis,
                                              group_clips=groups, user_request=goal)
            lines = written["tool_excute_result"]["group_scripts"]
            self.assertEqual([item["raw_text"] for item in lines], ["手心", "远方"])
            calls = samples.complete.await_args_list
            self.assertEqual(len(calls), 4)
            for call in calls:
                self.assertIn(goal, call.kwargs["user_prompt"])
                self.assertNotIn("/private", call.kwargs["user_prompt"])
                self.assertNotIn(goal, call.kwargs["system_prompt"])
            self.assertNotIn("封面", calls[1].kwargs["user_prompt"])
            self.assertIn("补充约束", calls[2].kwargs["user_prompt"])
            self.assertNotIn("80%", calls[0].kwargs["system_prompt"])
            self.assertNotIn("2-4", calls[1].kwargs["system_prompt"])
            self.assertNotIn("第一人称", calls[3].kwargs["system_prompt"])
            self.assertIs(state.llm, samples)

    async def test_default_passthrough(self) -> None:
        """未要求筛选、重排和字幕时不启动额外模型，原生默认流程保留全部画面。"""
        with workspace() as cfg:
            from direction import StudioFilter, StudioGroup, StudioScript
            from open_storyline.nodes.node_state import NodeState
            from open_storyline.nodes.node_summary import NodeSummary

            state = NodeState("demo", "skip", "zh", NodeSummary(), AsyncMock(), None)
            shots = {"clips": [{"clip_id": "still", "kind": "image", "source_ref": {"media_id": "m1"}}]}
            analysis = {"overall": "", "clip_captions": [{"clip_id": "still", "caption": "封面"}]}
            filtered = await StudioFilter(cfg)(state, split_shots=shots, understand_clips=analysis, user_request="")
            self.assertEqual(filtered["tool_excute_result"]["selected"], ["still"])
            grouped = await StudioGroup(cfg)(state, filter_clips=filtered["tool_excute_result"], mode="default")
            self.assertEqual(grouped["tool_excute_result"]["groups"][0]["clip_ids"], ["still"])
            written = await StudioScript(cfg)(state, mode="default")
            self.assertEqual(written["tool_excute_result"]["group_scripts"], [])
            state.llm.complete.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
