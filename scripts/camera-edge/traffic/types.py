"""门店本地客流分析的内存契约。轨迹和图像不属于上报协议。"""

from dataclasses import dataclass, field
from typing import Literal

type Point = tuple[float, float]  # 相对于分析画幅归一化的点。
type Polygon = tuple[Point, ...]  # 不重复首顶点的闭合多边形。

HEAT_WIDTH = 34  # 分析画幅横向每 16 个像素一格。
HEAT_HEIGHT = 20  # 纵向格数，编号从左上角起逐行递增。


@dataclass(slots=True)
class HeatDelta:
    """一个有效计划秒的稀疏网格增量，仅含格号和累计量，禁止写入轨迹标识。"""

    dwell: dict[int, float] = field(default_factory=dict)  # 脚点可见人秒。
    passages: dict[int, int] = field(default_factory=dict)  # 确认进入的次数。


@dataclass(frozen=True, slots=True)
class Track:
    """已确认单镜轨迹的一次实际观测，框为 BGR24 分析画幅的像素 xyxy。"""

    local_id: int
    box: tuple[float, float, float, float]
    score: float

    @property
    def foot(self) -> Point:
        """取分析画幅中人体底边中心，供分区、遮蔽和交接共用。"""
        return ((self.box[0] + self.box[2]) / (2 * 544), self.box[3] / 320)


@dataclass(frozen=True, slots=True)
class Door:
    """一个主视角的有限门线和两侧稳定确认区。"""

    key: str
    line: tuple[Point, Point]
    outside: Polygon
    inside: Polygon


@dataclass(frozen=True, slots=True)
class Zone:
    """可验证进出的统计区域，按底边中心判断归属。"""

    key: str
    polygon: Polygon


@dataclass(frozen=True, slots=True)
class Event:
    """供桶累计的匿名事件，at 是事件发生的 UTC 秒，seconds 仅用于时长项。"""

    key: str
    kind: Literal["in", "out", "uncertain", "enter", "dwell", "visible", "left", "right", "both", "estimated"]
    at: float
    seconds: float = 0.0


def rule_version(revision: int, fingerprint: str) -> str:
    """持久化与配置校验共用的标定版本号。"""
    return f"p1.{revision}.{fingerprint[:16]}"
