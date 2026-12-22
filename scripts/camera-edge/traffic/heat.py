"""单镜热度。仅接收通过质量门槛的观测，位置留在内存，对监控桥只交付固定时段粗网格。"""

from dataclasses import dataclass
from datetime import datetime
from math import ceil, floor, hypot
from pathlib import Path
from typing import Literal, TypedDict
from zoneinfo import ZoneInfo

from .config import Channel, Plan
from .geometry import contains, position
from .store import WINDOW, Store
from .types import HEAT_HEIGHT as HEIGHT
from .types import HEAT_WIDTH as WIDTH
from .types import HeatDelta, Polygon, Track

_MARGIN = .125  # 跨出原格两像素后才开始确认经过，停留仍按实际脚点累计。
_MIN_COVERAGE = .8  # 同一时段的有效时长占计划时长的最低比例。
_MIN_SECONDS = 60  # 过短的有效观测不足以展示热点。
_ZONE = ZoneInfo("Asia/Shanghai")  # 门店营业日按北京时间划分。


@dataclass(slots=True)
class _Step:
    """同一连续观测内的确认格和待判定格。只保存格号，缺席或切代立即抛弃。"""

    stable: int
    pending: int | None = None
    since: float = 0.

    def near(self, x: float, y: float) -> bool:
        """判断当前落点是否仍在原格或其边缘滞回带。"""
        row, col = divmod(self.stable, WIDTH)
        return (-_MARGIN <= x - col <= 1 + _MARGIN and -_MARGIN <= y - row <= 1 + _MARGIN)

    def advance(self, at: float, cell: int, x: float, y: float) -> int | None:
        """连续两次离格才确认上个实际落点。快走只计可见格，不在跳过的格内插点。"""
        if self.near(x, y):
            self.pending = None
            return None
        if self.pending is None:
            self.pending, self.since = cell, at
            return None
        if at - self.since < .1 - 1e-6:
            return None
        self.stable = self.pending
        self.pending, self.since = (None if self.near(x, y) else cell), at
        return self.stable


class HeatGrid:
    """一条通道的短时脚点状态。当前秒累计值和跨秒防抖状态分离。"""

    def __init__(self, exclude: tuple[Polygon, ...]) -> None:
        """保存此版本的隐私区和不可通行区，区域内的脚点不累计热度。"""
        self._exclude = exclude
        self._steps: dict[int, _Step] = {}
        self._cells: list[int] = []
        self._delta = HeatDelta()

    def observe(self, at: float, visible: list[Track]) -> None:
        """使用单镜规则已筛选和去重的本帧结果。消失后再出现只建立初始所在格。"""
        steps: dict[int, _Step] = {}
        self._cells.clear()
        for track in visible:
            if not track.spatial_valid:
                continue
            foot = track.foot
            if (not all(0 <= v <= 1 for v in foot)
                    or any(contains(poly, foot) for poly in self._exclude)):
                continue
            x, y = foot[0] * WIDTH, foot[1] * HEIGHT
            cell = min(HEIGHT - 1, int(y)) * WIDTH + min(WIDTH - 1, int(x))
            self._cells.append(cell)
            step = self._steps.get(track.local_id)
            if step is None:
                step = _Step(cell)
            else:
                entered = step.advance(at, cell, x, y)
                if entered is not None:
                    passages = self._delta.passages
                    passages[entered] = passages.get(entered, 0) + 1
            steps[track.local_id] = step
        self._steps = steps

    def integrate(self, elapsed: float) -> None:
        """对每个左端足点累计同一段有效人秒，不随推理帧率或观看人数改变。"""
        dwell = self._delta.dwell
        for cell in self._cells:
            dwell[cell] = dwell.get(cell, 0.) + elapsed

    def finish_second(self, *, reset: bool) -> HeatDelta:
        """取出本秒稀疏增量。通道中断或质量门槛失败时销毁跨帧状态。"""
        if reset:
            self._cells.clear()
            self._steps.clear()
        delta, self._delta = self._delta, HeatDelta()
        return delta


class HeatReport(TypedDict):
    """监控桥可见的匿名汇总。矩阵按行排列，非正常状态不返回格值或历史参考。"""

    status: Literal["ok", "empty", "insufficient", "missing", "disabled"]
    width: int
    height: int
    start: int
    end: int
    coverage: float
    values: list[int]
    blocked: list[int]  # 禁止前端平滑穿越的格号，包含遮挡区的边缘余量。
    reference: float | None


def _blocked(index: int, exclude: tuple[Polygon, ...]) -> bool:
    """用格心到边的半对角线余量，保守屏蔽所有与排除区相交的格。"""
    row, column = divmod(index, WIDTH)
    center = (column + .5) / WIDTH, (row + .5) / HEIGHT
    radius = hypot(.5 / WIDTH, .5 / HEIGHT)
    return any(position(poly, center, radius) >= 0 for poly in exclude)


def _release(cells: dict[int, float], excluded: set[int], passages: bool) -> list[int]:
    """按整人秒或入格次数限精度，过滤孤立的短停留和单次经过，小样本整窗不出图。"""
    minimum = 2 if passages else .5
    released = [0] * (WIDTH * HEIGHT)
    amount = 0.
    for index, value in cells.items():
        if index not in excluded and value >= minimum:
            released[index] = floor(value + .5)
            amount += value
    return released if amount >= (3 if passages else 5) else []


def midnight(now: int) -> int:
    """返回当前上海营业日的 UTC 起点。"""
    return int(datetime.fromtimestamp(now, _ZONE).replace(hour=0, minute=0, second=0).timestamp())


def blocked_cells(source: Channel) -> set[int]:
    """按机位规则派生不可发布和不可插值的网格。"""
    masks = source.heat_masks
    return {i for i in range(WIDTH * HEIGHT) if _blocked(i, masks)} if masks else set()


def heat_report(source: Channel, start: int, end: int, passages: bool,
                rows: list[tuple[float, dict[int, float]]], *, blocked: set[int] | None = None) -> HeatReport:
    """实时和离线共用的样本门槛。首行是当前窗口，可选的后续行仅用于离线历史参照。"""
    result: HeatReport = {
        "status": "missing" if source.heatmap else "disabled", "width": WIDTH, "height": HEIGHT,
        "start": start, "end": end, "coverage": 0., "values": [], "blocked": [], "reference": None,
    }
    if not source.heatmap or start >= end or not rows or not rows[0][0]:
        return result
    valid, cells = rows[0]
    duration = end - start
    result["coverage"] = min(1., valid / duration)
    required = max(_MIN_SECONDS, duration * _MIN_COVERAGE)
    if valid < required:
        result["status"] = "insufficient"
        return result
    if not cells:
        result["status"] = "empty"
        return result
    excluded = blocked_cells(source) if blocked is None else blocked
    result["values"] = _release(cells, excluded, passages)
    if not result["values"]:
        result["status"] = "insufficient"
        return result
    result["status"] = "ok"
    result["blocked"] = sorted(excluded)
    history = sorted(value for observed, matrix in rows[1:] if observed >= required
                     for value in _release(matrix, excluded, passages) if value)
    if len(history) >= 10:
        result["reference"] = float(history[ceil(.98 * len(history)) - 1])
    return result


def read_heat(db: Path, plan: Plan, channel: str, metric: Literal["dwell", "passages"],
              period: Literal["15m", "1h", "today"], now: int) -> HeatReport:
    """离线验收只读已结束的五分钟桶，缺测计入分母。使用前三天相同时段的合格样本估算 P98。"""
    if metric not in ("dwell", "passages") or period not in ("15m", "1h", "today"):
        raise ValueError("热度口径或时段无效")
    if channel not in plan.channels or type(now) is not int or not plan.active(now):
        raise PermissionError("通道或时段未获授权")
    source = plan.channels[channel]
    end = now // WINDOW * WINDOW
    start = midnight(now) if period == "today" else end - (900 if period == "15m" else 3600)
    start = min(end, max(start, plan.start))
    passages = metric == "passages"
    windows = [(start - d * 86400, end - d * 86400) for d in range(4) if start - d * 86400 >= plan.start]
    rows = Store.heat_windows(db, plan.shop, plan.gateway, channel, source.revision,
                              source.fingerprint, windows, passages=passages) if source.heatmap and start < end else []
    return heat_report(source, start, end, passages, rows)
