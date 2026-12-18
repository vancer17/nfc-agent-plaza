"""P2-R0 跨阶段故障标识和脱敏报告，仅接收代码中定义的分类与数值。"""

import json


class StepFailure(RuntimeError):
    """仅携带内部步骤标识的失败，禁止包含服务端原文。"""


def report(stage: str, **details: object) -> None:
    """输出不含账号或 SDP 的结构化阶段结果。

    :param stage: 固定步骤名称。
    :param details: 仅由调用方提供的计数、状态或时延。
    """
    print(json.dumps({"stage": stage, **details}, ensure_ascii=False), flush=True)
