"""单镜匿名会话同时驱动预览和区域归属。续显不延长可信期限，不直接产生访问。"""

from dataclasses import dataclass, replace
from typing import Literal

from .contracts import Box, Door, Event, Polygon, Track
from .geometry import near_segment
from .sessions import Sessions
from .tracking import Tracker
from .visits import Visits


@dataclass(frozen=True, slots=True)
class PreviewBox:
    """counted 决定本帧人数及绘制集合。未入选的实测只留在内部快照。"""

    track: Track
    counted: bool
    state: Literal["weak", "held"] | None = None

    def as_dict(self) -> dict[str, object]:
        """保持普通实测的原有字段，只有续显时才带状态。"""
        return {
            "trackId": self.track.local_id,
            "xyxy": list(self.track.xyxy),
            "score": self.track.score,
            "counted": self.counted,
            **({"state": self.state} if self.state else {}),
        }


@dataclass(frozen=True, slots=True)
class _Anchor:
    """上次高分实测，绝不使用连续弱框更新。"""

    at: float
    track: Track
    still: bool


def _iou(a: Track, b: Track) -> float:
    """按归一化画幅求交并比。"""
    x, y, r, d = a.xyxy
    u, v, w, h = b.xyxy
    area = max(0, min(r, w) - max(x, u)) * max(0, min(d, h) - max(y, v))
    return area / ((r - x) * (d - y) + (w - u) * (h - v) - area)


def _shift(a: Track, b: Track) -> float:
    """中心在两个归一化坐标轴上的最大位移。"""
    x, y, r, d = a.xyxy
    u, v, w, h = b.xyxy
    return max(abs(x + r - u - w), abs(y + d - v - h)) / 2


def _still(a: Track, b: Track) -> bool:
    """框的大小和中心都足够稳定才允许短时停在原处。"""
    return _iou(a, b) >= 0.65 and _shift(a, b) <= 0.025


class Preview:
    """单机位实时人数和框共用同一批轨迹，另行保留轻量的区域归属。"""

    def __init__(self, fps: int, door: Door | None, zones: dict[str, Polygon]) -> None:
        """入口采用较短窗口，室内 3 FPS 时可跨过一帧漏检重新关联。"""
        self._tracker = Tracker(fps, lost_track_buffer=24 if door else 27)
        self._door = door
        self._sessions = Sessions(fps)
        self.visits = Visits(zones)
        self._weak_seconds, self._hold_seconds = (0.45, 0.4) if door else (0.75, 0.7)
        self._anchors: dict[int, _Anchor] = {}

    def update(
        self,
        at: float,
        boxes: list[Box],
        *,
        gap: bool,
        events: list[Event] | None = None,
    ) -> tuple[list[PreviewBox], dict[str, int]]:
        """复用检测候选，不读取图像，不增加推理。"""
        raw = self._tracker.update(at, boxes)
        sessions = self._sessions.update(at, raw, gap=gap)
        if self._sessions.retired:
            for ident in self._sessions.retired:
                self._anchors.pop(ident, None)
            cuts = self.visits.retire(self._sessions.retired)
            if events is not None:
                events.extend(cuts)
        return self.select(at, sessions, gap=gap, events=events)

    def _continue(
        self, at: float, last: _Anchor, t: Track | None, strong: list[Track]
    ) -> PreviewBox | None:
        """优先同轨实测，静止目标完全漏检时才冻结，重叠的强轨迹优先。"""
        prev = last.track
        age = at - last.at
        if age > self._weak_seconds + 1e-6:
            return None
        if any(
            _iou(prev, other) >= 0.45 or (t and _iou(t, other) >= 0.45)
            for other in strong
        ):
            return None
        if t:
            overlap = _iou(prev, t)
            # 远处的小框轻微平移就会降低交并比。较低分则要求同轨、近乎重合。
            if (
                (t.score >= 0.4 and overlap >= 0.4 and _shift(prev, t) <= 0.03)
                or (t.score >= 0.3 and overlap >= 0.45)
                or (t.score >= 0.15 and overlap >= 0.75 and _shift(prev, t) <= 0.025)
            ):
                return PreviewBox(t, True, "weak")
            if not _still(prev, t):
                return None
        if age > self._hold_seconds + 1e-6 or not last.still:
            return None
        x, y, r, d = prev.xyxy
        if min(x, y, 1 - r, 1 - d) < 0.01:
            return None
        if self._door and near_segment(*self._door.line, prev.foot, 0.04):
            return None
        return PreviewBox(Track(prev.local_id, prev.xyxy, 0.0), True, "held")

    def select(
        self,
        at: float,
        tracks: list[Track],
        *,
        gap: bool,
        events: list[Event] | None = None,
    ) -> tuple[list[PreviewBox], dict[str, int]]:
        """缺测或降频切换时放弃旧保持。冲突或超时后须重新取得强观测。"""
        if gap:
            self._anchors.clear()
        strong = [t for t in tracks if t.counted]
        weak = {t.local_id: t for t in tracks if not t.counted}
        anchors = {}
        result = []
        for t in strong:
            last = self._anchors.get(t.local_id)
            anchors[t.local_id] = _Anchor(
                at, t, last is not None and _still(last.track, t)
            )
            result.append(PreviewBox(t, True))
        for key, last in self._anchors.items():
            if key in anchors:
                continue
            box = self._continue(at, last, weak.get(key), strong)
            if box:
                weak.pop(key, None)
                # 弱框已显示出移动迹象，下一帧缺测时不能又退回原处。
                if last.still and not _still(last.track, box.track):
                    last = replace(last, still=False)
                anchors[key] = last
                result.append(box)
        self._anchors = anchors
        result.extend(PreviewBox(t, False) for t in weak.values())
        result.sort(key=lambda b: (b.counted, b.track.score), reverse=True)
        counts, emitted = self.visits.update(
            at, [b.track for b in result if b.counted], gap=gap
        )
        if events is not None:
            events.extend(emitted)
        return result, counts
