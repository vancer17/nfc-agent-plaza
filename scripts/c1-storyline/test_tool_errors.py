"""原生 Agent 工具回执协议测试。覆盖框架错误、MCP 失败与异常格式，不运行模型。"""

import asyncio
from contextlib import redirect_stdout
from io import StringIO
from types import SimpleNamespace
from unittest import TestCase, main
from unittest.mock import AsyncMock, patch

from langchain_core.messages import ToolMessage
from langgraph.types import Command
from pydantic import BaseModel, ValidationError
from turn_outcome import TurnEvents, parameter_error


class ReceiptTests(TestCase):
    """原生错误无论如何包装，都必须阻止误交付。"""

    def test_protocol(self) -> None:
        """确保异常内容不能进入日志，状态优先于原始文本标记。"""
        secret = "private-user-parameter"
        for content, kwargs in [
            (secret, {"status": "error"}), ([{"type": "text", "text": secret}], {"status": "error"}),
            (secret, {"status": "error", "additional_kwargs": {"mcp_raw_text": True}}),
            ("{}", {"additional_kwargs": {"isError": True}}), ("{'isError':True}", {}),
            (secret, {}), ("[1, 2]", {}), ("{}", {}),
        ]:
            with self.subTest(content=content):
                message = ToolMessage(content=content, tool_call_id="x", **kwargs)
                events = TurnEvents()
                stream = StringIO()
                with patch("sys.__stdout__", stream), redirect_stdout(stream):
                    result = asyncio.run(events.middleware().awrap_tool_call(
                        SimpleNamespace(tool_call={"name": "storyline_render_video", "id": "x"}),
                        AsyncMock(return_value=Command(update={"messages": [message]}))))
                self.assertEqual(result.status, "error")
                self.assertEqual(events.errors, {"x"})
                self.assertNotIn(secret, stream.getvalue())
                self.assertNotIn(secret, result.content)

    def test_safe_field(self) -> None:
        """拒绝将用户输入映射键或具体值当作可记录字段。"""
        class Options(BaseModel):
            """模拟含用户映射的工具。"""
            items: dict[str, int]
        with self.assertRaises(ValidationError) as error:
            Options(items={"privateKey": "privateValue"})
        problem = parameter_error(error.exception, Options)
        self.assertEqual(problem.field, "items")
        self.assertNotIn("private", str(problem))


if __name__ == "__main__":
    main()
