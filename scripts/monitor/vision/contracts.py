"""门店客流的单镜数据契约。图像和短期轨迹只存在于内存，统计库仅接受匿名汇总。"""

from dataclasses import dataclass
from typing import Literal

type Point = tuple[float, float]  # 归一化到摄像机原始视野的点。
type Polygon = tuple[Point, ...]  # 顶点列表，末点不重复首点。
type Box = tuple[
    float, float, float, float, float
]  # 分析画幅内的左上、右下和行人置信度。
WIDTH = 544  # 检测及跟踪共用的中间画幅宽度。
HEIGHT = 320  # 检测及跟踪共用的中间画幅高度。
LOW = 0.1  # 只供二次关联的低分框下限。
HIGH = 0.5  # 新轨迹及业务统计所需的实测分数。


@dataclass(frozen=True, slots=True)
class Track:
    """一次实测，归一化框与编号只在当前机位的当前跟踪段有效。"""

    local_id: int
    xyxy: tuple[float, float, float, float]
    score: float

    @property
    def counted(self) -> bool:
        """弱观测可帮助续轨，只有达到业务门槛的实测参与历史统计。"""
        return self.score >= HIGH

    @property
    def foot(self) -> Point:
        """多边形判定与热力使用相同的归一化底边中心。"""
        return (self.xyxy[0] + self.xyxy[2]) / 2, self.xyxy[3]


@dataclass(frozen=True, slots=True)
class Door:
    """判断方向所需的有限门线及分居两侧的稳定确认区域。"""

    line: tuple[Point, Point]
    inside: Polygon
    outside: Polygon


@dataclass(frozen=True, slots=True)
class Event:
    """已确认的匿名事件，门线事件不关联统计区。"""

    key: str
    kind: Literal["in", "out", "uncertain", "enter", "dwell", "cut"]
    at: float
    seconds: float = 0.0
    estimated: float = 0.0  # 完整停留中由两端同区实测支持的缺测秒数。
