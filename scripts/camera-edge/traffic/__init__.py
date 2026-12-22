"""门店客流分析。按需装载 CPU 依赖，不改变采集进程。"""

from typing import TYPE_CHECKING

from .calibration_receipt import CommitSignal
from .config import Channel, Plan, load_plan
from .geometry import side
from .guard import PlanGuard
from .maintenance import camera_access
from .sharing_store import LocalSource, SharingStore, SourceInvalid, Summary
from .store import WINDOW, Store
from .types import Event, Rect

if TYPE_CHECKING:
    from .analysis import (
        AnalysisFrame,
        LiveAnalysis,
        serve_analysis,
        stream_analysis,
    )
    from .features import RetailEncoder
    from .frames import Sample, subscribed
    from .inference import Box, Detector, mask
    from .tracking import ByteTracker

__all__ = [
    "WINDOW",
    "AnalysisFrame",
    "Box",
    "ByteTracker",
    "Channel",
    "CommitSignal",
    "Detector",
    "Event",
    "LiveAnalysis",
    "LocalSource",
    "Plan",
    "PlanGuard",
    "Rect",
    "RetailEncoder",
    "Sample",
    "SharingStore",
    "SourceInvalid",
    "Store",
    "Summary",
    "camera_access",
    "load_plan",
    "mask",
    "serve_analysis",
    "side",
    "stream_analysis",
    "subscribed",
]


def __getattr__(name: str) -> object:
    """监控桥使用采样时才加载图像依赖，汇总和互联进程保持轻量。

    :param name: 包级公开成员。
    :returns: 分析观测类型或订阅入口。
    :raises AttributeError: 未公开的名称。
    """
    if name in ("Sample", "subscribed"):
        from . import frames
        return getattr(frames, name)
    if name in ("Box", "Detector", "mask"):
        from . import inference
        return getattr(inference, name)
    if name == "RetailEncoder":
        from .features import RetailEncoder
        return RetailEncoder
    if name == "ByteTracker":
        from .tracking import ByteTracker
        return ByteTracker
    if name in ("AnalysisFrame", "LiveAnalysis", "serve_analysis", "stream_analysis"):
        from . import analysis
        return getattr(analysis, name)
    raise AttributeError(name)
