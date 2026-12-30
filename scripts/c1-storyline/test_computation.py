"""C1 通用计算和只读会话验收。实际启动隔离进程与 FireRed，模型响应由离线样例提供。"""

from __future__ import annotations

import asyncio
import json
import os
from pathlib import Path
import sys
from typing import Any
import unittest
from unittest.mock import patch

sys.dont_write_bytecode = True
from computation import compute, read_output
from run import stage_files, workspace

SAMPLE = Path(__file__).resolve().parents[2] / "public/a2/window-lunch.mp4"
CODE = """
import json, subprocess
from pathlib import Path
timeline = json.loads(Path('/input/timeline.json').read_text())
transcript = json.loads(Path('/input/transcript.json').read_text())
assert timeline['version'] == transcript['version'] == 2
assert timeline['clips'][0]['source'] == 'm1.mp4' and 'assetId' not in timeline['clips'][0]
assert transcript['lines'][0]['text'] == '开场白'
assert not Path('/input/versions.json').exists()
try:
    Path('/input/transcript.json').write_text('不能修改')
    raise AssertionError('输入必须只读')
except OSError:
    pass
subprocess.run(['ffmpeg','-v','error','-ss','0.2','-i','/input/preview.mp4','-frames:v','1','frame.png'],check=True)
frame = Image.open('frame.png')
print('封面',frame.size)
show(frame.crop((0,0,100,100)))
"""


class ComputeTests(unittest.TestCase):
    """覆盖文件、网络、进程、回看以及原生回合自然结束边界。"""

    def test_isolation(self) -> None:
        """仅一个明确授权的别名可读，代码不能使用父进程密钥、目录、网络或前次计算文件。"""
        code = """
import resource, socket
from pathlib import Path
assert 'C1_PRIVATE_SENTINEL' not in os.environ
assert not Path('/proc').exists() and not Path('/home').exists()
assert not Path('/tmp/storyline.sock').exists()
assert os.listdir('/input') == ['m1.mp4']
assert Path('/input/m1.mp4').is_file()
assert not os.access('/input/m1.mp4',os.W_OK)
assert not os.access('/dev/shm',os.W_OK)
assert resource.getrlimit(resource.RLIMIT_NPROC)[1] <= 32
assert socket.if_nameindex() == [(1, 'lo')]
Path('notes.txt').write_text('临时文件')
print('本轮完成')
"""
        with patch.dict(os.environ, C1_PRIVATE_SENTINEL="test"):
            text, frames = asyncio.run(compute(code, {"m1.mp4": SAMPLE}))
        self.assertEqual(text.strip(), "本轮完成")
        self.assertFalse(frames)
        text, _ = asyncio.run(compute("print(os.listdir('/input'),os.listdir('/tmp'))", {}))
        self.assertEqual(text.strip(), "[] []")
        with self.assertRaises(ValueError):
            asyncio.run(compute("", {"../example.mp4": SAMPLE}))
        with self.assertRaises(ValueError):
            read_output(b"\x00\xff\xff\xff\xff")

    def test_conversation(self) -> None:
        """首轮无素材交付长脚本。只读任务的回看选择正确版本，不因调过工具而催导出。"""
        from langchain_core.messages import AIMessage, ToolMessage
        from langchain_core.outputs import ChatGeneration, ChatResult
        from langchain_openai import ChatOpenAI

        calls: list[str] = []
        script = "创作脚本。" * 550

        async def answer(llm: ChatOpenAI, messages: list[Any], **kwargs: Any) -> ChatResult:
            """替换外部通信，保留主模型、原生工具协议和视觉模型之间真实的消息传递。"""
            calls.append(llm.model_name)
            if llm.model_name == "vision":
                data = messages[-1].content[-1]["image_url"]["url"]
                self.assertTrue(data.startswith("data:image/jpeg;base64,"))
                response = AIMessage(content="看到了窗边")
            elif isinstance(messages[-1], ToolMessage):
                self.assertIn("看到了窗边", messages[-1].content)
                self.assertIn("封面", messages[-1].content)
                response = AIMessage(content="[00:00] 窗边开场。")
            else:
                tools = [item["function"]["name"] for item in kwargs["tools"]]
                self.assertFalse(any(item.endswith(("revise_timeline", "propose_media", "render_video")) for item in tools))
                if "预览" in json.loads(messages[-1].content)["本次要求"]:
                    name = next(item for item in tools if item.endswith("compute_python"))
                    response = AIMessage(content="", tool_calls=[{"name": name, "id": "run", "args": {"code": CODE}}])
                else:
                    response = AIMessage(content=script)
            return ChatResult(generations=[ChatGeneration(message=response)])

        for preview in (False, True):
            with (workspace() as cfg, patch.object(ChatOpenAI, "_should_stream", return_value=False),
                  patch.object(ChatOpenAI, "_agenerate", answer)):
                from studio import create

                for model, tag in ((cfg.llm, "chat"), (cfg.vlm, "vision")):
                    model.api_key, model.model, model.base_url = "unused", tag, "http://127.0.0.1:9"
                job: dict[str, Any] = {"prompt": "写脚本", "assets": []}
                if preview:
                    job.update(prompt="只看预览版", readOnly=True, preview={
                        "path": str(SAMPLE), "version": 2, "durationMs": 12000,
                        "timeline": {"clips": [{"id": "shot-1", "assetId": "original"}], "subtitles": []},
                        "transcript": [{"id": "speech-1", "text": "开场白", "startMs": 40, "endMs": 500}],
                    },
                               assets=[{"id": "original", "name": "原片", "path": str(SAMPLE)}],
                               reference=json.dumps({"assetId": "another", "version": 2}))
                result, snapshot, video = asyncio.run(create(cfg, job, stage_files(job, Path.cwd())))
                self.assertEqual(result, {"reply": "[00:00] 窗边开场。" if preview else script})
                self.assertIsNone(snapshot)
                self.assertIsNone(video)
        self.assertEqual(calls, ["chat", "chat", "vision", "chat"])


if __name__ == "__main__":
    unittest.main()
