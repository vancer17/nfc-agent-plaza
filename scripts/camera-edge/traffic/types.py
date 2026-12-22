"""门店本地客流分析的内存契约。轨迹和图像不属于上报协议。"""

from dataclasses import dataclass, field
from typing import Literal

from camera_edge import HEIGHT, WIDTH

type Rect = tuple[float, float, float, float]  # 业务画幅的像素 xyxy。
type Point = tuple[float, float]  # 相对于分析画幅归一化的点。
type Polygon = tuple[Point, ...]  # 不重复首顶点的闭合多边形。

HEAT_WIDTH = 34  # 分析画幅横向每 16 个像素一格。
HEAT_HEIGHT = 20  # 纵向格数，编号从左上角起逐行递增。
LOW_CONFIDENCE = .1  # 检测候选与已确认轨迹的弱实测下限，不允许弱候选独自起轨。
HIGH_CONFIDENCE = .5  # 单镜起轨、强观测关联和非空间人数计量下限。


def foot(box: Rect) -> Point:
    """在关联前的隐私过滤和关联后的计量中使用相同的归一化脚点。

    :param box: 标准业务画幅内的实测框。
    :returns: 框底边中心相对于业务画幅的位置。
    """
    return ((box[0] + box[2]) / (2 * WIDTH), box[3] / HEIGHT)


@dataclass(slots=True)
class HeatDelta:
    """一个有效计划秒的稀疏网格增量，仅含格号和累计量，禁止写入轨迹标识。"""

    dwell: dict[int, float] = field(default_factory=dict)  # 脚点可见人秒。
    passages: dict[int, int] = field(default_factory=dict)  # 确认进入的次数。


@dataclass(frozen=True, slots=True)
class Track:
    """已确认轨迹的当帧实测；不以该对象传递运动预测或历史框。

    ``position_valid`` 只由本版机位明确核准的位置区域赋予，检测分数本身
    不能证明框底边是可信脚点。``observed_at`` 是本跟踪段内的源 PTS 秒数。
    """

    local_id: int
    box: Rect
    score: float
    position_valid: bool = False
    observed_at: float | None = None
    candidate_index: int | None = field(default=None, compare=False, repr=False)  # 仅内存核查关联，不进入经营库。

    @property
    def evidence(self) -> Literal["strong", "weak", "unobserved"]:
        """按本次实测强度标识证据；无效编号或分数不能冒充观测。"""
        if self.local_id < 0 or not LOW_CONFIDENCE <= self.score <= 1:
            return "unobserved"
        return "strong" if self.score >= HIGH_CONFIDENCE else "weak"

    @property
    def previewable(self) -> bool:
        """已确认轨迹的强弱实测均可展示，弱观测必须带独立样式。"""
        return self.evidence != "unobserved"

    @property
    def countable(self) -> bool:
        """仅强实测可参与不依赖位置的视野人数统计。"""
        return self.evidence == "strong"

    @property
    def spatial_valid(self) -> bool:
        """空间计量另需人工核准的位置证据，不能由显示资格推导。"""
        return self.countable and self.position_valid

    @property
    def visible(self) -> bool:
        """旧消费者的强实测兼容别名；新预览和业务分别用独立资格。"""
        return self.countable

    @property
    def foot(self) -> Point:
        """取本次实测的脚点，供分区、热度和交接共用。

        :returns: 归一化底边中心。
        """
        return foot(self.box)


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
