"""单机位客流引擎。接收真实源时间与候选框，独立推进跟踪、规则、热力和匿名营业汇总。"""

from collections.abc import Mapping
from dataclasses import asdict
from math import isfinite
from pathlib import Path
from re import fullmatch
from time import time

from .contracts import HIGH, Box, Door, Event, Point, Polygon, Track
from .geometry import validate_door, validate_polygon
from .heat import HeatGrid
from .rules import Rules
from .store import Store, day_start
from .tracking import Tracker


def _key(value: object) -> str:
    """只接受工作台下发的机位、来源或区域短标识，不将视频源地址作为统计键。"""
    if not isinstance(value, str) or not fullmatch(r"[A-Za-z0-9_-]{1,64}", value):
        raise ValueError("客流标识无效")
    return value


def _point(value: object) -> Point:
    """读取二维归一化坐标，禁止布尔值和非有限数。"""
    if (
        not isinstance(value, list)
        or len(value) != 2
        or not all(type(v) in (int, float) and 0 <= v <= 1 for v in value)
    ):
        raise ValueError("画面坐标无效")
    return float(value[0]), float(value[1])


def _polygon(value: object) -> Polygon:
    """检查标定区域顶点数并转换为不可变几何。"""
    if not isinstance(value, list) or not 3 <= len(value) <= 64:
        raise ValueError("标定区至少需要三个点，最多六十四个点")
    return tuple(_point(v) for v in value)


def _door(value: object) -> Door | None:
    """可选门线须有两个端点及分居两侧的确认区，缺省时只统计区域。"""
    if value is None:
        return None
    if not isinstance(value, dict) or value.keys() != {"line", "inside", "outside"}:
        raise ValueError("门线配置无效")
    line = value["line"]
    if not isinstance(line, list) or len(line) != 2:
        raise ValueError("门线必须有两个点")
    door = Door(
        (_point(line[0]), _point(line[1])),
        _polygon(value["inside"]),
        _polygon(value["outside"]),
    )
    validate_door(door)
    return door


def _zones(value: object) -> dict[str, Polygon]:
    """检查统计区的业务标识、数量和多边形，允许区域嵌套或重叠。"""
    if not isinstance(value, list) or len(value) > 16:
        raise ValueError("每机位最多支持十六个统计区")
    zones: dict[str, Polygon] = {}
    for raw in value:
        if not isinstance(raw, dict) or "polygon" not in raw:
            raise ValueError("统计区配置无效")
        key = _key(raw.get("key"))
        if key in zones:
            raise ValueError("统计区标识重复")
        polygon = _polygon(raw.get("polygon"))
        validate_polygon(polygon)
        zones[key] = polygon
    return zones


class Engine:
    """一条采集连接的统计会话，重连时重建并只恢复已入账的汇总。"""

    def __init__(
        self,
        rule: Mapping[str, object],
        db_path: Path,
        shop_id: str,
        *,
        offline: bool = False,
    ) -> None:
        """绑定已启用的机位修订。只有显式离线回放保留匿名事件时间用于核查。"""
        fps, quality, revision = (
            rule.get("fps"),
            rule.get("quality"),
            rule.get("revision"),
        )
        if (
            rule.get("enabled") is not True
            or type(fps) is not int
            or fps not in (3, 5, 10)
            or type(revision) is not int
            or not 1 <= revision <= 2**53 - 1
            or not isinstance(quality, str)
            or quality not in ("main", "sub")
        ):
            raise ValueError("机位未启用或分析参数无效")
        camera, source = _key(rule.get("cameraId")), _key(rule.get("sourceId"))
        zones = _zones(rule.get("zones", []))
        self._rules = Rules(_door(rule.get("door")), zones)
        self._heat = HeatGrid()
        self._tracker = Tracker(fps)
        self._rate = self._target = fps
        self._offline = offline
        self._events: list[Event] = []
        self._last: float | None = None
        self._tracks: list[Track] = []
        self._current = 0
        self._counts = dict.fromkeys(zones, 0)
        self._closed = False
        self._store = Store(db_path, shop_id, camera, source, revision, quality)
        self._day = day_start(time())
        self._totals = self._store.totals(self._day)

    def _record(self, at: float, events: list[Event]) -> None:
        """先原子入账，再推进本机位当日汇总。延迟确认的事件仍归到发生日。"""
        self._store.record(events)
        if self._offline:
            self._events.extend(events)
        day = day_start(at)
        if self._day != day:
            self._day = day
            self._totals = self._store.totals(day)
            return
        for event in events:
            if day_start(event.at) == day:
                key = (event.key, event.kind)
                count, seconds = self._totals.get(key, (0, 0.0))
                self._totals[key] = count + 1, seconds + event.seconds

    def observe(
        self, at: float, boxes: list[Box], *, reduced: bool = False
    ) -> dict[str, object]:
        """提交成功推理的真实帧，空检测代表有效观测，源时刻必须严格递增。"""
        if self._closed:
            raise RuntimeError("机位分析会话已结束")
        if not isfinite(at) or self._last is not None and at <= self._last:
            raise ValueError("分析时间戳无效或发生倒退")
        # 降频和恢复的第一帧各切断一次积分，之后按实际采样档位检查缺测。
        # 跟踪器使用绝对源时间，不用切换时重建身份。
        rate = 2 if reduced else self._target
        gap = self._last is not None and (
            self._rate != rate or at - self._last > 1.6 / rate + 0.02
        )
        self._rate = rate
        tracks = self._tracker.update(at, boxes)
        visible = [track for track in tracks if track.score >= HIGH]
        counts, events = self._rules.update(at, visible, gap=gap)
        self._heat.update(at, visible, gap=gap)
        self._record(at, events)
        self._current, self._counts = len(visible), counts
        self._last = at
        self._tracks = sorted(tracks, key=lambda track: track.score, reverse=True)[:200]
        return self.snapshot()

    def snapshot(self) -> dict[str, object]:
        """生成工作台快照。当前观测与当日访问分开，只有完成访问才计入停留总秒数。"""
        zones = []
        for key, current in self._counts.items():
            visits, seconds = self._totals.get((key, "dwell"), (0, 0.0))
            zones.append(
                {
                    "key": key,
                    "current": current,
                    "entries": self._totals.get((key, "enter"), (0, 0.0))[0],
                    "visits": visits,
                    "dwellSeconds": seconds,
                }
            )
        result: dict[str, object] = {
            "boxes": [
                {"trackId": t.local_id, "xyxy": list(t.xyxy), "score": t.score}
                for t in self._tracks
            ],
            "summary": {
                "current": self._current,
                "entries": self._totals.get(("door", "in"), (0, 0.0))[0],
                "exits": self._totals.get(("door", "out"), (0, 0.0))[0],
                "zones": zones,
            },
            "heat": self._heat.snapshot(),
        }
        if self._offline:
            result["events"] = [asdict(event) for event in self._events]
        return result

    def close(self) -> None:
        """截断未完成的访问，释放持久库。允许离线调用方读取收尾后的快照。"""
        if self._closed:
            return
        self._closed = True
        try:
            if self._last is not None:
                self._record(self._last, self._rules.close())
        finally:
            self._tracks.clear()
            self._store.close()
