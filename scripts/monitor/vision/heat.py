"""单镜热度。按源时间滚动累计脚点可见人秒和入格次数，不持久化轨迹。"""

from collections import deque
from dataclasses import dataclass

from .contracts import Track

WIDTH = 34  # 中间画幅每 16 个像素对应一个水平网格。
HEIGHT = 20  # 由上至下、逐行编号。
_MARGIN = 0.125  # 跨出原格约两个像素后才确认经过。
_WINDOW = 300  # 实时热力覆盖最近五分钟。


@dataclass(slots=True)
class _Step:
    """同一连续观测内的确认格和待判定格。只保存格号，缺席或切代立即抛弃。"""

    stable: int
    pending: int | None = None
    since: float = 0.0

    def near(self, x: float, y: float) -> bool:
        """判断当前落点是否仍在原格或其边缘滞回带。"""
        row, col = divmod(self.stable, WIDTH)
        return -_MARGIN <= x - col <= 1 + _MARGIN and -_MARGIN <= y - row <= 1 + _MARGIN

    def advance(self, at: float, cell: int, x: float, y: float) -> int | None:
        """连续两次离格才确认上个实际落点。快走只计可见格，不在跳过的格内插点。"""
        if self.near(x, y):
            self.pending = None
            return None
        if self.pending is None:
            self.pending, self.since = cell, at
            return None
        if at - self.since < 0.1 - 1e-6:
            return None
        self.stable = self.pending
        self.pending, self.since = (None if self.near(x, y) else cell), at
        return self.stable


@dataclass(slots=True)
class _Slice:
    """只保留匿名格号，可在窗口左边界精确扣除已过期的人秒与入格次数。"""

    start: float
    end: float
    cells: tuple[int, ...]
    passages: tuple[int, ...]


class HeatGrid:
    """以稀疏增量维护固定大小的热度网格，实测中断时禁止位置外推。"""

    def __init__(self) -> None:
        """新建空时间窗，断流或标定变化后不沿用旧位置。"""
        self._slices: deque[_Slice] = deque()
        self._dwell = [0.0] * (WIDTH * HEIGHT)
        self._passages = [0] * (WIDTH * HEIGHT)
        self._valid = 0.0
        self._steps: dict[int, _Step] = {}
        self._cells: dict[int, int] = {}
        self._last: float | None = None

    def _integrate(self, cells: tuple[int, ...], elapsed: float) -> None:
        """计入或扣除一个可信区间，空场也贡献有效观测秒数。"""
        self._valid = max(0.0, self._valid + elapsed)
        for index in cells:
            self._dwell[index] = max(0.0, self._dwell[index] + elapsed)

    def update(self, at: float, visible: list[Track], *, gap: bool) -> None:
        """按真实时间差对前后均可见的脚点积分。缺测后重新确认入格，不为跳过的格补点。"""
        if gap:
            self._steps.clear()
            self._cells.clear()
        steps: dict[int, _Step] = {}
        cells: dict[int, int] = {}
        changes: list[int] = []
        for track in visible:
            u, v = track.foot
            x, y = u * WIDTH, v * HEIGHT
            cell = min(HEIGHT - 1, int(y)) * WIDTH + min(WIDTH - 1, int(x))
            cells[track.local_id] = cell
            step = self._steps.get(track.local_id)
            if step is None:
                step = _Step(cell)
            else:
                entered = step.advance(at, cell, x, y)
                if entered is not None:
                    changes.append(entered)
                    self._passages[entered] += 1
            steps[track.local_id] = step
        if self._last is not None and not gap:
            active = tuple(value for k, value in self._cells.items() if k in cells)
            self._integrate(active, at - self._last)
            self._slices.append(_Slice(self._last, at, active, tuple(changes)))
        self._steps, self._cells, self._last = steps, cells, at
        self._expire(at - _WINDOW)

    def _expire(self, cutoff: float) -> None:
        """逐段移除过期记录。跨越左边界的片段仅保留有效的后半段。"""
        while self._slices and self._slices[0].start < cutoff:
            old = self._slices[0]
            self._integrate(old.cells, old.start - min(old.end, cutoff))
            if old.end > cutoff:
                old.start = cutoff
                return
            self._slices.popleft()
            for index in old.passages:
                self._passages[index] -= 1

    def snapshot(self) -> dict[str, object]:
        """返回独立数组，供实时订阅或短片离线对照；有效秒数单列。"""
        return {
            "width": WIDTH,
            "height": HEIGHT,
            "dwell": self._dwell.copy(),
            "passages": self._passages.copy(),
            "validSeconds": self._valid,
        }
