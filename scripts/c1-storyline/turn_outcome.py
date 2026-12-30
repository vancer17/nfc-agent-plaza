"""内容工作台单轮交付信号。复用 FireRed 的工具事件，只收取节点名和错误类别。"""

from __future__ import annotations

import ast
import asyncio
import json
import sys
from collections import Counter
from typing import Any

from langchain.agents.middleware import wrap_tool_call
from langgraph.errors import GraphBubbleUp
from langgraph.types import Command
from pydantic import ValidationError

from langchain_core.messages import AIMessage, BaseMessage, ToolMessage

# 仅影响本轮成片资格的三种写操作。读取、选镜和写稿均可合法结束于文字答复。
VIDEO_TOOLS = {"plan_timeline_pro", "revise_timeline", "render_video"}


class MissingTimeline(ValueError):
    """导出依赖的时间线尚未建立或已经失效。"""


class InvalidEdit(ValueError):
    """参数未通过校验，节点尚未执行。"""

    field = ""
    reason = ""


def failed_tool(message: ToolMessage) -> bool:
    """上游捕获的执行错误也可能被包装为成功送达的工具消息。"""
    return message.status == "error" or message.additional_kwargs.get("isError") is True


def parameter_error(error: ValidationError, schema: Any) -> InvalidEdit:
    """模型仅收到声明过的字段和约束。未知字典键、原始输入和异常上下文不能出现在日志中。"""
    problem = error.errors(include_input=False, include_context=False, include_url=False)[0]
    model = schema.model_json_schema()
    fields = {k for node in (model, *model.get("$defs", {}).values()) for k in node.get("properties", {})}
    path = ".".join(str(k) for k in problem["loc"] if k in fields or isinstance(k, int))[:100]
    detail = problem["type"]
    issue = InvalidEdit(f"参数 {path or '结构'} 校验失败（{detail}），请按工具定义更正后重试。")
    issue.field, issue.reason = path, detail
    return issue


def diagnostic(stage: str, kind: str, attempt: int, field: str = "", reason: str = "") -> None:
    """只发结构化事件，宿主再次校验。绝不输出异常消息、参数值、供应商原文或堆栈。"""
    event = dict(stage=stage, errorType=kind, attempt=attempt, field=field, reason=reason)
    print("c1_error:" + json.dumps(event, separators=(",", ":")), file=sys.__stdout__, flush=True)


def classify(out: Any) -> tuple[ToolMessage | None, str]:
    """优先使用原生状态。只有 FireRed 的成功信封需要解包，纯文本和多块错误不参与解析。"""
    if isinstance(out, Command):
        update = out.update
        messages = update.get("messages") if isinstance(update, dict) else None
        out = messages[0] if isinstance(messages, list) and len(messages) == 1 else None
    if not isinstance(out, ToolMessage):
        return None, "InvalidReceipt"
    if failed_tool(out):
        return out, "ToolInvocationError" if out.status == "error" else "ToolError"
    if out.additional_kwargs.get("mcp_raw_text") is True:
        return out, ""
    # 固定版 save_media_content_after 将字典转成 Python 字面量，只有该信封有 isError。
    if isinstance(out.content, str) and len(out.content) <= 262144:
        try:
            data = ast.literal_eval(out.content)
            if isinstance(data, dict) and isinstance(data.get("isError"), bool):
                if data["isError"]:
                    return out, "ToolError"
                if isinstance(data.get("summary"), dict):
                    return out, ""
        except (SyntaxError, ValueError, TypeError, RecursionError, OverflowError):
            pass
    return None, "InvalidReceipt"


class TurnEvents:
    """在原生工具循环内统一处理节点回执，实际渲染成功与否仍以快照、视频及调用编号判定。"""

    def __init__(self) -> None:
        self.errors: set[str] = set()
        # 同一条模型回复可能并发发出有依赖的操作。只在最外层排队，避免锁住 MCP 自动补齐的子调用。
        self._turn_lock = asyncio.Lock()
        self.attempts: Counter[str] = Counter()
        self.last = "assistant"

    def middleware(self) -> Any:
        """为单个 Agent 创建工具中间件，取消、暂停与框架控制信号照常传出。"""
        @wrap_tool_call
        async def receive(request: Any, handler: Any) -> ToolMessage:
            """把错误反馈给本轮模型，不让上游文本解析或错误的二次包装终止对话。"""
            call = request.tool_call
            name = call["name"].removeprefix("storyline_")
            if name in VIDEO_TOOLS:
                self.last = name
            self.attempts[name] += 1
            attempt = self.attempts[name]
            field = reason = ""
            hint = "工具未完成。请检查输入和依赖，纠正后再试，不能据此声称已交付。"
            try:
                async with self._turn_lock:
                    message, kind = classify(await handler(request))
                if message is not None and not kind:
                    return message
                if kind == "ToolError" and name == "revise_timeline":
                    hint = ("时间线未修改。请核对授权素材别名、原片范围、镜头编号和图层时长。"
                            "新建 video 只需列出 source 和原片 startMs、endMs，编号由系统分配。")
                if kind == "ToolInvocationError":
                    hint = "工具调用未通过校验。请按参数定义核对类型、必填项和允许的值。"
            except GraphBubbleUp:
                raise
            except Exception as exc:
                kind = type(exc).__name__
                if isinstance(exc, (MissingTimeline, InvalidEdit)):
                    hint = str(exc)
                    if isinstance(exc, InvalidEdit):
                        field, reason = exc.field, exc.reason
                        if reason:
                            kind = "ValidationError"
            if name in VIDEO_TOOLS:
                self.errors.add(call["id"])
            diagnostic(name, kind, attempt, field, reason)
            return ToolMessage(content=hint, status="error", name=call["name"], tool_call_id=call["id"],
                               additional_kwargs={"isError": True, "error_type": kind})

        return receive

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
