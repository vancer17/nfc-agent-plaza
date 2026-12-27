"""单镜短时匿名会话。只改写关联编号，既不补测，也不保存图像或外观。"""

from collections import defaultdict
from dataclasses import dataclass
from itertools import combinations
from typing import Protocol

from .contracts import Track

# 匹配距离以目标宽高为单位，两个配对代价相近时宁可不接续。
_AMBIGUITY = 0.12
_EPS = 1e-6


class AssociationHint(Protocol):
    """预留 P6 歧义消解接口。候选为本机位短期会话号，默认无提供者。"""

    def choose(
        self, at: float, track: Track, candidates: tuple[int, ...]
    ) -> int | None:
        """仅可在时空约束内选择已有会话。无法判断时返回 None。"""
        ...


def nested_boxes(a: Track, b: Track) -> bool:
    """同一头顶、宽度相近且高度悬殊的嵌套框；平常的交叠不做合并。"""
    x, y, r, d = a.xyxy
    u, v, w, h = b.xyxy
    small_w = min(r - x, w - u)
    small_h = min(d - y, h - v)
    ratio = small_h / max(d - y, h - v)
    return (
        0.25 <= ratio <= 0.65
        and small_w >= 0.7 * max(r - x, w - u)
        and abs(y - v) <= 0.1 * small_h
        and abs(x + r - u - w) <= 0.3 * small_w
        and min(r, w) - max(x, u) >= 0.9 * small_w
    )


def _cold_duplicates(candidates: list[Track]) -> set[int]:
    """两个目标都没有历史时，只排除唯一且近乎共用顶边的全身框内的上身框。"""
    neighbors: dict[int, list[int]] = defaultdict(list)
    smaller: set[int] = set()
    for a, b in combinations(candidates, 2):
        if not nested_boxes(a, b):
            continue
        x, y, r, d = a.xyxy
        u, v, w, h = b.xyxy
        if max(abs(x - u), abs(r - w)) > 0.05 * min(r - x, w - u) or abs(
            y - v
        ) > 0.05 * min(d - y, h - v):
            continue
        neighbors[a.local_id].append(b.local_id)
        neighbors[b.local_id].append(a.local_id)
        smaller.add(a.local_id if d - y < h - v else b.local_id)
    return {
        raw
        for raw in smaller
        if len(neighbors[raw]) == 1 and len(neighbors[neighbors[raw][0]]) == 1
    }


@dataclass(slots=True)
class _Session:
    """最后一次强观测与短程速度，跟踪器的原始编号仅供当前进程关联。"""

    at: float
    track: Track
    vx: float = 0.0
    vy: float = 0.0
    still: bool = False

    def observe(self, at: float, t: Track, interval: float) -> None:
        """长缺口或全身和上身切换时停止外推，避免用框形变化估计速度。"""
        dt = at - self.at
        x, y, r, d = self.track.xyxy
        u, v, w, h = t.xyxy
        self.vx = self.vy = 0.0
        self.still = False
        if 0 < dt <= interval + _EPS and not nested_boxes(self.track, t):
            self.vx = (u + w - x - r) / (2 * dt)
            self.vy = (v + h - y - d) / (2 * dt)
            self.still = max(abs(self.vx) / (r - x), abs(self.vy) / (d - y)) <= 0.35
        self.track, self.at = t, at

    def compatible(self, at: float, t: Track, interval: float) -> bool:
        """保留相邻快速移动。实测和速度预测均相距过远时，即使原编号一致也须重建。"""
        age = at - self.at
        if age > interval + _EPS:
            return self.cost(at, t) is not None
        x, y, r, d = self.track.xyxy
        u, v, w, h = t.xyxy
        dx, dy = (u + w - x - r) / 2, (v + h - y - d) / 2
        width, height = max(r - x, w - u), max(d - y, h - v)
        return (
            min(
                max(abs(dx) / width, abs(dy) / height),
                max(abs(dx - self.vx * age) / width, abs(dy - self.vy * age) / height),
            )
            <= 1.5
        )

    def cost(self, at: float, t: Track) -> float | None:
        """按目标尺度、源时间和短程运动比较错过的轨迹。超时或跨度太大则拒绝。"""
        age = at - self.at
        x, y, r, d = self.track.xyxy
        u, v, w, h = t.xyxy
        size = min(
            min(r - x, w - u) / max(r - x, w - u),
            min(d - y, h - v) / max(d - y, h - v),
        )
        if size <= 0.65:
            # 上身框单独留下时，必须紧接上一强观测且顶部和左右位置吻合。
            return 0.45 if age <= 0.75 + _EPS and nested_boxes(self.track, t) else None
        horizon = min(age, 0.65)
        dx = (u + w - x - r) / 2 - self.vx * horizon
        dy = (v + h - y - d) / 2 - self.vy * horizon
        distance = max(abs(dx) / (r - x), abs(dy) / (d - y))
        cost = distance + 0.5 * (1 - size)
        # 越久远的轨迹越要求位置与尺度吻合，且不跨过时限再次复用。
        return cost if cost <= max(0.18, 0.56 - 0.2 * age) else None


class Sessions:
    """每个机位独立维护。轨迹换号后只恢复双向都能明确匹配的会话。"""

    def __init__(self, fps: int, *, hint: AssociationHint | None = None) -> None:
        """按采样周期判断相邻实测，所有超时均使用源时钟秒数。"""
        self._interval = 1.6 / fps + 0.02
        self._hint = hint
        self._live: dict[int, _Session] = {}
        self._next = 1
        # 仅本帧已明确失效的会话，供预览层撤下旧框、访问层截断计时。
        self.retired: set[int] = set()

    def _recover(
        self, at: float, new: dict[int, Track], lost: set[int]
    ) -> dict[int, int]:
        """检查双方的次优配对，避免两个新目标争用同一段历史或靠遍历顺序拼接。"""
        rows: dict[int, list[tuple[float, int]]] = defaultdict(list)
        columns: dict[int, list[tuple[float, int]]] = defaultdict(list)
        for raw, t in new.items():
            for key in lost:
                cost = self._live[key].cost(at, t)
                if cost is not None:
                    rows[raw].append((cost, key))
                    columns[key].append((cost, raw))

        links = {}
        for raw, matches in rows.items():
            matches.sort()
            best, key = matches[0]
            if len(matches) > 1 and matches[1][0] - best < _AMBIGUITY:
                if self._hint is None:
                    continue
                choices = tuple(k for c, k in matches if c - best < _AMBIGUITY)
                pick = self._hint.choose(at, new[raw], choices)
                if pick is None or pick not in choices:
                    continue
                key = pick
            contenders = sorted(columns[key])
            if contenders[0][1] != raw or (
                len(contenders) > 1 and contenders[1][0] - contenders[0][0] < _AMBIGUITY
            ):
                continue
            links[raw] = key
        # 有竞争但未获选的旧轨迹不可在下一帧又以弱观测复活。
        for key in columns.keys() - links.values():
            self.retired.add(key)
            del self._live[key]
        return links

    def update(self, at: float, tracks: list[Track], *, gap: bool) -> list[Track]:
        """每个会话只返回一份实测。弱框只能沿用强观测，不能建会话或刷新期限。"""
        if len({t.local_id for t in tracks}) != len(tracks):
            raise ValueError("同帧重复的跟踪编号")
        self.retired.clear()
        if gap:
            self.retired.update(self._live)
            self._live.clear()
        strong = {t.local_id: t for t in tracks if t.counted}
        owners = {}
        for key, state in list(self._live.items()):
            age = at - state.at
            raw = state.track.local_id
            # 连续弱检测可能让原始编号保留很久。恢复强观测时仍须符合运动约束。
            if age > (2.0 if state.still else 1.5) + _EPS or (
                raw in strong and not state.compatible(at, strong[raw], self._interval)
            ):
                self.retired.add(key)
                del self._live[key]
            else:
                owners[raw] = key

        links = {raw: owners[raw] for raw in strong if raw in owners}
        new = {raw: t for raw, t in strong.items() if raw not in links}
        if new:
            lost = self._live.keys() - links.values()
            if lost:
                links.update(self._recover(at, new, lost))

        # 只抑制既有目标旁新出现的嵌套框。两个已有独立历史的行人交错时仍计两人。
        known = [strong[raw] for raw in links]
        fresh = [
            t
            for raw, t in new.items()
            if raw not in links and sum(nested_boxes(t, other) for other in known) != 1
        ]
        duplicates = _cold_duplicates(fresh) if len(fresh) > 1 else set()
        for t in fresh:
            raw = t.local_id
            if raw in duplicates:
                continue
            links[raw] = self._next
            self._live[self._next] = _Session(at, t)
            self._next += 1

        occupied = set(links.values())
        result = []
        for t in tracks:
            if t.counted:
                key = links.get(t.local_id)
                if key is None:
                    continue
                self._live[key].observe(at, t, self._interval)
            else:
                key = owners.get(t.local_id)
                if key not in self._live or key in occupied:
                    continue
            result.append(Track(key, t.xyxy, t.score))
        return result
