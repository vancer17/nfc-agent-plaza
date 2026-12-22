"""边缘经营分析的本地授权与标定。默认只在登记的视野内计数，不推断门、收银或镜头关系。"""

import json
import math
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from typing import Literal

from camera_edge.config import read_private, slug

from .association import Route, parse_association
from .geometry import validate_door, validate_polygon
from .types import Door, Point, Polygon, Zone, rule_version


@dataclass(frozen=True)
class Channel:
    """在指定设备、帧率与源画幅上生效的一版观测规则。"""

    key: str
    source: str
    fps: int
    size: tuple[int, int]
    label: str
    revision: int
    fingerprint: str
    exclude: tuple[Polygon, ...]
    zones: tuple[Zone, ...]
    door: Door | None
    heatmap: bool = False  # 需单独许可才在边缘保留空间分布汇总。
    heat_exclude: tuple[Polygon, ...] = ()
    position_regions: tuple[Polygon, ...] = ()  # 经核准可使用框底定位的区域；缺省不声明脚点可靠。
    track_memory_seconds: float = 1.0
    visit_memory_seconds: float = 1.0

    @property
    def heat_masks(self) -> tuple[Polygon, ...]:
        """热度同时排除隐私区和不可通行区，后者不改变预览或客流计数。"""
        return self.exclude + self.heat_exclude

    @property
    def view(self) -> str:
        """逻辑通道的默认区域 ID，展示名不参与历史关联。"""
        return "view-" + self.key

    @property
    def kinds(self) -> dict[str, str]:
        """仅登记本机位已定义的统计口径。"""
        keys = {self.view: "view", **{z.key: "zone" for z in self.zones}}
        if self.door:
            keys[self.door.key] = "door"
        return keys

    @property
    def version(self) -> str:
        """把规则版本和配置摘要绑定到统计修订。"""
        return rule_version(self.revision, self.fingerprint)


@dataclass(frozen=True)
class Plan:
    """单店 UTC 时间轴。限时计划左闭右开，明确选择长期运行时没有截止时间。"""

    shop: str
    gateway: str
    start: int
    end: int | None
    channels: dict[str, Channel]
    route: Route | None
    retention_days: int | None = None

    @property
    def mode(self) -> Literal["scheduled", "continuous"]:
        """配置入口已检查两种计划互斥，运行中只保存一份生效边界。"""
        return "continuous" if self.end is None else "scheduled"

    def active(self, utc: float) -> bool:
        """永久模式也须检查生效时间，非有限时间戳不能进入取帧、分析或热度。"""
        return math.isfinite(utc) and self.start <= utc and (self.end is None or utc < self.end)

    def scheduled_end(self) -> int:
        """合成回放和独立验收必须使用明确定义的有限观测区间。"""
        if self.end is None:
            raise ValueError("请为离线验收指定限时计划")
        return self.end


def integer(value: object, low: int, high: int) -> int:
    """严格校验 JSON 整数，禁止布尔值冒充档位、时间或代次。"""
    if type(value) is not int or not low <= value <= high:
        raise ValueError("整数超出有效范围")
    return value


def _point(value: object) -> Point:
    """仅接受两个归一化坐标。"""
    if not isinstance(value, list) or len(value) != 2 or any(
            type(v) not in (int, float) or not 0 <= v <= 1 for v in value):
        raise ValueError("坐标不在分析画幅内")
    return (float(value[0]), float(value[1]))


def _polygon(points: object) -> Polygon:
    """将用户顶点转换为校验过的简单多边形。"""
    if not isinstance(points, list):
        raise TypeError("区域需要顶点列表")
    polygon = tuple(_point(point) for point in points)
    validate_polygon(polygon)
    return polygon


def _memory(value: object) -> float:
    """短时记忆显式使用秒，拒绝布尔、非有限数值和无界身份保留。"""
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or not .2 <= value <= 10:
        raise ValueError("短时记忆需为 0.2 至 10 秒")
    return float(value)


def fingerprint(raw: dict[str, object]) -> str:
    """对已校验通道计算统一标定指纹，旧规则保留原始数字表示和摘要算法。

    :param raw: 含修订与本版指标定义的完整机位行。
    :returns: 不受展示名称影响的 SHA-256。
    """
    return sha256(json.dumps({k: v for k, v in raw.items() if k != "label"},
                             sort_keys=True, allow_nan=False).encode()).hexdigest()


def _channel(raw: object) -> Channel:
    """严格校验授权、画幅和可选空间规则，只有显示名变化时保持统计版本。"""
    if not isinstance(raw, dict) or raw.keys() - {
        "id", "source_id", "fps", "size", "label", "revision", "exclude", "zones", "door", "authorized",
        "heatmap", "heat_exclude", "position_regions", "track_memory_seconds", "visit_memory_seconds",
    } or raw.get("authorized") is not True:
        raise ValueError("仅能分析已授权的通道，禁止未知配置字段")
    size, label = raw.get("size"), raw.get("label", "")
    if not isinstance(size, list) or len(size) != 2:
        raise ValueError("需核实原始画幅")
    if not isinstance(label, str) or len(label) > 40 or not label.isprintable():
        raise ValueError("区域显示名无效")
    heatmap = raw.get("heatmap", False)
    if type(heatmap) is not bool:
        raise ValueError("热力统计开关必须为布尔值")
    excluded, areas = raw.get("exclude", []), raw.get("zones", [])
    heat_excluded = raw.get("heat_exclude", [])
    position_regions = raw.get("position_regions", [])
    if not all(isinstance(v, list) and len(v) <= 16 for v in (excluded, areas, heat_excluded, position_regions)):
        raise ValueError("分区或遮蔽配置无效")
    zones = []
    for zone in areas:
        if not isinstance(zone, dict) or zone.keys() != {"key", "polygon"}:
            raise ValueError("分区配置无效")
        zones.append(Zone(slug(zone["key"]), _polygon(zone["polygon"])))
    door = None
    if "door" in raw:
        rule = raw["door"]
        if not isinstance(rule, dict) or rule.keys() != {"key", "line", "outside", "inside"}:
            raise ValueError("需同时确认门线、内外区域")
        line = rule["line"]
        if not isinstance(line, list) or len(line) != 2:
            raise ValueError("门线端点无效")
        door = Door(slug(rule["key"]), (_point(line[0]), _point(line[1])),
                    _polygon(rule["outside"]), _polygon(rule["inside"]))
        validate_door(door)
    return Channel(slug(raw.get("id")), slug(raw.get("source_id")), integer(raw.get("fps", 5), 1, 10),
                   (integer(size[0], 1, 16384), integer(size[1], 1, 16384)), label.strip(),
                   integer(raw.get("revision"), 1, 2**31-1), fingerprint(raw),
                   tuple(_polygon(p) for p in excluded), tuple(zones), door, heatmap,
                   tuple(_polygon(p) for p in heat_excluded),
                   position_regions=tuple(_polygon(p) for p in position_regions),
                   track_memory_seconds=_memory(raw.get("track_memory_seconds", 1.0)),
                   visit_memory_seconds=_memory(raw.get("visit_memory_seconds", 1.0)))


def check_keys(channel: Channel, keys: set[str]) -> None:
    """按全店范围登记不重复的统计项，防止同一入口有多个主机位。

    :param channel: 已验证的几何与统计定义。
    :param keys: 此计划此前已登记的视野、分区与入口标识。
    :raises ValueError: 统计项冲突。
    """
    kinds = channel.kinds
    if keys.intersection(kinds) or len(kinds) != 1 + len(channel.zones) + int(channel.door is not None):
        raise ValueError("主机位、通道或统计项重复")
    keys.update(kinds)


def parse_plan(raw: dict[str, object]) -> Plan:
    """校验独立的授权窗口，阻止重复来源、主机位冲突和无意的跨镜启用。"""
    rows = raw.get("channels")
    if raw.keys() - {"shop", "gateway", "mode", "start", "end", "channels", "association", "retention_days"} or (
            not isinstance(rows, list) or not 1 <= len(rows) <= 64):
        raise ValueError("分析计划或通道数无效")
    start = integer(raw.get("start"), 0, 4_102_444_800)
    mode = raw.get("mode", "scheduled")
    retention = None
    if mode == "continuous":
        if "end" in raw:
            raise ValueError("长期模式不能同时指定截止时间")
        end = None
        if "retention_days" in raw:
            retention = integer(raw["retention_days"], 1, 3650)
    elif mode == "scheduled" and "retention_days" not in raw:
        end = integer(raw.get("end"), start + 1, start + 31 * 86400)
    else:
        raise ValueError("计划模式或保留策略无效")
    channels: dict[str, Channel] = {}
    keys: set[str] = set()
    sources: set[str] = set()
    for row in rows:
        c = _channel(row)
        if c.source in sources or c.key in channels:
            raise ValueError("主机位、通道或统计项重复")
        check_keys(c, keys)
        channels[c.key] = c
        sources.add(c.source)
    return Plan(slug(raw.get("shop")), slug(raw.get("gateway")), start, end, channels,
                parse_association(raw.get("association"), set(channels)), retention)


def load_plan(path: Path) -> Plan:
    """实时与回放使用相同的私有计划，不读取采集设备或网关凭据。"""
    return parse_plan(read_private(path))
