"""单镜标定的候选计划。只读私有计划及匿名进度，复用 P1 几何和版本校验。
预检不控制设备或统计进程，不允许浏览器上传计划、修订、路径和授权参数。
"""

import json
import os
import stat
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

import cv2
import numpy as np
from numpy.typing import NDArray

from camera_edge import MAX_CONFIG, private_dir

from .config import Channel, Plan, parse_plan
from .frames import HEIGHT, WIDTH
from .maintenance import review
from .sharing_store import _snapshot, unique_fields
from .store import WINDOW
from .types import Polygon

type Document = dict[str, object]  # 仅在边缘进程内解析的 JSON 对象。
type Raster = NDArray[np.uint8]  # 与 CPU 分析画幅对齐的二值几何栅格。
_GROUPS = ("exclude", "heat_exclude", "zones", "position_regions")  # 缺省为空列表的可编辑字段。


def encoded(document: Document) -> bytes:
    """统一候选计划和校验确认的编码，保留整数与浮点数的原始类型。

    :param document: 候选计划或内部确认字段。
    :returns: 不包含非有限值的 UTF-8 字节。
    """
    return json.dumps(document, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


@dataclass(frozen=True, slots=True)
class Snapshot:
    """同一文件描述符读取的计划、文件内容摘要与替换标识。"""

    raw: Document
    plan: Plan
    digest: str
    stamp: str

    def row(self, channel: str) -> Document:
        """定位获准的单个通道，不按展示名称匹配。

        :param channel: 本机逻辑通道。
        :returns: 当前原始 JSON 中的完整通道行。
        """
        channels = self.raw["channels"]
        if channel not in self.plan.channels or not isinstance(channels, list):
            raise PermissionError("标定目标不在当前计划")
        result: Document = next(item for item in channels if item["id"] == channel)
        return result


def snapshot(config: Path) -> Snapshot:
    """从私有文件读取一次，避免摘要与解析结果跨代。

    :param config: 安装时指定的计划文件。
    :returns: 当前可用于条件编辑的完整快照。
    """
    private_dir(config.parent)
    with os.fdopen(os.open(config, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077
                or info.st_size > MAX_CONFIG or info.st_nlink != 1):
            raise PermissionError("标定计划不是本账号的私有文件")
        body = stream.read(MAX_CONFIG + 1)
        latest = config.lstat()
        if not os.path.samestat(info, latest) or len(body) != info.st_size or info.st_ctime_ns != latest.st_ctime_ns:
            raise FileExistsError("标定计划已更新")
    raw = json.loads(body, object_pairs_hook=unique_fields)
    if not isinstance(raw, dict):
        raise TypeError("计划格式无效")
    plan = parse_plan(raw)
    stamp = f"{info.st_dev}.{info.st_ino}.{info.st_ctime_ns}"
    try:
        marker = (config.parent / f".maintenance.{plan.shop}.{plan.gateway}.json").lstat()
        stamp += f".{marker.st_ino}.{marker.st_ctime_ns}"
    except FileNotFoundError:
        pass
    return Snapshot(raw, plan, sha256(body).hexdigest(), stamp)


def geometry(row: Document) -> Document:
    """按白名单导出几何，避免把设备配置或隐含的授权字段发给标定员。

    :param row: 通过完整计划校验的通道行。
    :returns: 单门线、位置核准区及可编辑几何列表。
    """
    result = {field: row.get(field, []) for field in _GROUPS}
    if "door" in row:
        result["door"] = row["door"]
    return result


def _pixels(points: Polygon, size: tuple[int, int]) -> NDArray[np.int32]:
    """使用与 P1 遮挡相同的坐标舍入。

    :param points: 归一化多边形或线段。
    :param size: 参与本次分析的实际宽高。
    :returns: 分析画幅上的顶点数组。
    """
    values: NDArray[np.int32] = np.rint(np.array(points) * size).astype(np.int32)
    return values


def _raster(points: Polygon, size: tuple[int, int]) -> Raster:
    """将一条门线或单个区域变换为校验栅格，完全在边界外时保持空白。

    :param points: 已校验的归一化点。
    :param size: 参与本次分析的实际宽高。
    :returns: 按分析像素采样的二值图。
    """
    image = np.zeros((size[1], size[0]), np.uint8)
    if len(points) == 2:
        a, b = _pixels(points, size)
        cv2.line(image, tuple(a), tuple(b), 1)
    else:
        cv2.fillPoly(image, [_pixels(points, size)], 1)
    return image


def _coverage(channel: Channel) -> list[str]:
    """按脚点统计语义检查门线、两侧确认区和可见性。

    :param channel: 已通过 P1 连续坐标校验的候选通道。
    :returns: 需要人工复核的非阻断提示。
    :raises ValueError: 门线或确认区没有可用的分析像素。
    """
    warnings: list[str] = []
    size = (WIDTH, HEIGHT)
    denied = np.zeros((size[1], size[0]), np.uint8)
    for polygon in channel.exclude:
        cv2.fillPoly(denied, [_pixels(polygon, size)], 1)
    approved = np.zeros_like(denied)
    for polygon in channel.position_regions:
        area = _raster(polygon, size)
        if not (area & (1 - denied)).any():
            raise ValueError("位置核准区没有可用像素，请核对遮挡和画面边界")
        approved |= area
    if not channel.position_regions:
        if channel.door or channel.zones:
            raise ValueError("请先核准可可靠定位脚点的范围，再发布门线或统计区")
        warnings.append("尚未核准位置，区域人数、过线和热力统计保持未知")
    door = channel.door
    if door is not None:
        for name, points in (("门线", door.line), ("门外确认区", door.outside), ("门内确认区", door.inside)):
            area = _raster(points, size)
            visible = area & (1 - denied)
            if not visible.any():
                raise ValueError(f"{name}没有可用像素，请核对遮挡和画面边界")
            if not (visible & approved).any():
                raise ValueError(f"{name}不在位置核准范围内")
            if (visible & (1 - approved)).any():
                warnings.append(f"{name}部分未核准位置，空间统计可能缺测")
            if (area & denied).any():
                warnings.append(f"{name}部分被遮挡，请确认脚点能连续出现")
            # 门线可见长度不足或确认区容不下小范围连续脚点时提示复核，不以此估计准确率。
            if (len(points) == 2 and int(visible.sum()) < 12) or (
                    len(points) > 2 and not cv2.erode(visible, np.ones((9, 9), np.uint8)).any()):
                warnings.append(f"{name}脚点空间较窄，请复核快走时的有效范围")
    occupied = np.zeros_like(denied)
    overlap = False
    for zone in channel.zones:
        area = _raster(zone.polygon, size)
        if not (area & approved & (1 - denied)).any():
            raise ValueError(f"统计区 {zone.key} 不在可见的位置核准范围内")
        if (area & (1 - denied) & (1 - approved)).any():
            warnings.append(f"统计区 {zone.key} 部分未核准位置，人数可能未知")
        if not (area & (1 - denied)).any():
            warnings.append(f"统计区 {zone.key} 没有可见脚点，请核对遮挡")
        if (area & occupied).any():
            overlap = True
        occupied |= area
    if overlap:
        warnings.append("统计区有重叠或接触，人数不能直接相加")
    return warnings


@dataclass(frozen=True, slots=True)
class Progress:
    """单路统计写入者已提交的版本与进度，使用数据库时不读取任何轨迹。"""

    revision: int = 0
    fingerprint: str = ""
    effective: int = -1
    second: int = -1
    observed: bool = False


def progress(db: Path, plan: Plan, *, observe: bool = False) -> dict[str, Progress]:
    """读取同一 SQLite 快照内的整计划写入边界，未安装分析服务时不创建数据库。

    :param db: 安装时指定的 P1 数据库。
    :param plan: 完整计划，用于约束门店、网关、通道和版本。
    :param observe: 是否检查新口径首个有效观测，缺测秒和空场必须分开。
    :returns: 每路已提交的绑定、进度与观测确认。
    """
    if not os.path.lexists(db):
        return {key: Progress() for key in plan.channels}
    result: dict[str, Progress] = {}
    with _snapshot(db) as conn:
        if conn.execute("SELECT shop,gateway FROM device WHERE slot=1").fetchone() != (plan.shop, plan.gateway):
            raise PermissionError("客流库与标定计划不匹配")
        for key, channel in plan.channels.items():
            current = conn.execute("SELECT revision,fingerprint,effective FROM bindings WHERE channel=?", (key,)).fetchone()
            cursor = conn.execute("SELECT version,second FROM progress WHERE channel=?", (key,)).fetchone()
            if cursor and (type(cursor[1]) is not int or cursor[1] < 0):
                raise ValueError("已结算秒无效")
            seen = False
            if observe and cursor and cursor[0] == channel.version and cursor[1] >= plan.start:
                # 预约在整桶边界生效，不用上个计划的历史有效秒确认本次恢复。
                required = channel.kinds
                observed = {row[0] for row in conn.execute(
                    "SELECT DISTINCT key FROM buckets WHERE channel=? AND version=? AND start>=? AND start<=? "
                    "AND json_extract(body,'$.valid_seconds')>0",
                    (key, channel.version, plan.start, cursor[1]),
                )}
                seen = required.keys() <= observed
            revision, fingerprint, effective = current or (0, "", -1)
            result[key] = Progress(revision, fingerprint, effective, cursor[1] if cursor else -1, seen)
    return result


@dataclass(frozen=True, slots=True)
class Candidate:
    """边缘生成的完整候选与对外受限的预检结果。"""

    original: Snapshot
    next_plan: Document
    summary: Document


def candidate(config: Path, db: Path, channel: str, draft: Document, base: str,
              moved: bool, effective: int) -> Candidate:
    """只合并单路几何并校验全计划。确认摘要绑定到文件身份、输出计划和维护范围。

    :param config: 唯一可发布的计划文件。
    :param db: 实际 P1 进度库。
    :param channel: 任务授权的单个通道。
    :param draft: 可提交几何白名单，缺省门线表示删除。
    :param base: 编辑依据的完整文件摘要。
    :param moved: 是否已进入 A2 独占移机复核流程。
    :param effective: 目标生效整秒，不能延长授权。
    :returns: 计划备份、候选计划及可公开的摘要。
    """
    original = snapshot(config)
    if original.digest != base:
        raise FileExistsError("计划已改变，请重新定格核对")
    plan = original.plan
    row = original.row(channel)
    if plan.route and channel in plan.route.channels:
        raise PermissionError("此机位已有跨镜关联，请转专项复核")
    if (type(moved) is not bool or not isinstance(draft, dict) or draft.keys() - {"door", *_GROUPS}
            or set(_GROUPS[:-1]) - draft.keys()):
        raise ValueError("仅允许提交指定机位的标定几何")
    records, pending = review(config, plan, channel if moved else None)
    if moved and pending != channel:
        raise PermissionError("缺少对应机位的待复核记录")
    before = geometry(row)
    updated = row.copy()
    incoming = geometry(draft)
    for key in ("door", *_GROUPS):
        if before.get(key) == incoming.get(key):
            continue  # 避免补写默认值或改变未编辑字段的数字表示。
        if key in incoming:
            updated[key] = incoming[key]
        else:
            updated.pop(key, None)
    if "door" in draft and draft["door"] is None:
        raise ValueError("删除门线时请移除该字段")
    changed = moved or before != incoming
    states = progress(db, plan)
    current = plan.channels[channel]
    revision = current.revision
    if changed:
        if not plan.active(effective) or effective % WINDOW:
            raise ValueError("下一个可用切换窗口不在本次计划授权内")
        if any(state.second >= effective for state in states.values()):
            raise FileExistsError("新计划不得覆盖已结算秒，请等待下一窗口")
        for key, check in states.items():
            other = plan.channels[key]
            if key != channel and (check.revision > other.revision or
                    (check.revision == other.revision and check.fingerprint != other.fingerprint)):
                raise FileExistsError("其他机位的进度与现有计划不符")
        revision = max(current.revision, states[channel].revision, records[channel].revision if channel in records else 0) + 1
        updated["revision"] = revision
    raw = original.raw.copy()
    rows = original.raw["channels"]
    if not isinstance(rows, list):
        raise TypeError("缺少标定通道")
    raw["channels"] = [updated if item is row else item for item in rows]
    if changed:
        raw["start"] = effective
    output = parse_plan(raw)
    new = output.channels[channel]
    if new.exclude[:len(current.exclude)] != current.exclude:
        raise PermissionError("原有隐私遮挡已锁定，只能追加")
    data = encoded(raw)
    if len(data) > MAX_CONFIG:
        raise ValueError("候选计划超过边缘配置容量")
    warnings = _coverage(new)
    if changed:
        warnings.append("切换期间整份计划的预览与统计会暂停，热度需重新累积，共享摘要可能暂不可用")
    risk = changed and current.door is not None
    if risk:
        warnings.append("该机位已有门线，升版后旧共享授权失效，请核实并重新配对")
    signature = sha256(encoded({"base": base, "file": original.stamp, "channel": channel,
                                "moved": moved, "candidate": sha256(data).hexdigest()})).hexdigest()
    return Candidate(original, raw, {"digest": signature, "changed": changed, "revision": revision,
                                     "effectiveAt": output.start * 1000, "warnings": warnings,
                                     "channels": len(plan.channels), "sharedRisk": risk})
