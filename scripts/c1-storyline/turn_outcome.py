"""内容工作台单轮交付信号。复用 FireRed 的工具事件，只收取节点名和错误类别。"""

from __future__ import annotations

import sys
from typing import Any

from langchain_core.messages import AIMessage, BaseMessage, ToolMessage

# 仅影响本轮成片资格的三种写操作。读取、选镜和写稿均可合法结束于文字答复。
VIDEO_TOOLS = {"plan_timeline_pro", "revise_timeline", "render_video"}


class MissingTimeline(ValueError):
    """导出依赖的时间线尚未建立或已经失效。"""


class InvalidEdit(ValueError):
    """参数未通过校验，节点尚未执行。"""


def failed_tool(message: ToolMessage) -> bool:
    """上游捕获的执行错误也可能被包装为成功送达的工具消息。"""
    return message.status == "error" or message.additional_kwargs.get("isError") is True


class TurnEvents:
    """收集本次原生执行中失败的调用，工具参数、原始异常和素材不进入持久化记录。"""

    def __init__(self) -> None:
        self.errors: set[str] = set()
        self.last = "assistant"

    def observe(self, event: str | dict[str, Any]) -> None:
        """接收上游已经归一化的 MCP 调用结果，也覆盖原生节点的内部错误。"""
        if not isinstance(event, dict) or event.get("name") not in VIDEO_TOOLS:
            return
        self.last = event["name"]
        if event.get("type") == "tool_end" and event.get("is_error"):
            self.errors.add(event["tool_call_id"])
            print("edit_error:" + self.last, file=sys.__stdout__, flush=True)

    def incomplete(self, messages: list[BaseMessage], required: bool) -> dict[str, str] | None:
        """未交付时以最后一次写入意图及其回执定位阶段，纯文字需求不推断失败。"""
        replies = {m.tool_call_id: m for m in messages if isinstance(m, ToolMessage)}
        for msg in reversed(messages):
            if not isinstance(msg, AIMessage):
                continue
            for call in (*msg.invalid_tool_calls, *reversed(msg.tool_calls)):
                name = (call.get("name") or "").removeprefix("storyline_")
                if name not in VIDEO_TOOLS:
                    continue
                tool = replies.get(call.get("id"))
                reason = "incomplete"
                if not tool or call in msg.invalid_tool_calls:
                    reason = "parameters"
                elif failed_tool(tool) or tool.tool_call_id in self.errors:
                    error = tool.additional_kwargs.get("error_type")
                    if error == "MissingTimeline":
                        reason = "sequence"
                    elif error in {"InvalidEdit", "ValidationError", "ToolInvocationError"}:
                        reason = "parameters"
                    else:
                        reason = "execution"
                return {"stage": name, "reason": reason}
        return {"stage": self.last, "reason": "incomplete"} if required else None
