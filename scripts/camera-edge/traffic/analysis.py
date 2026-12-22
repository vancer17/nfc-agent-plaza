"""P1 同帧分析预览。

仅在同账号监控桥订阅期间共享最近一次有效观测。推理线程发布已遮挡的检测输入
及隐私过滤后的匿名框。本机长连接按变更推送，兼容 HTTP 单次快照。未订阅时不复制或保留画面。
"""

import asyncio
import json
import math
import os
import re
import select
import socket
import time
from collections import Counter
from collections.abc import AsyncGenerator, Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import dataclass, field, replace
from fractions import Fraction
from pathlib import Path
from threading import BoundedSemaphore, Lock
from typing import TypedDict
from uuid import uuid4

import numpy as np
from numpy.typing import NDArray

from camera_edge import operation_revision as _revision
from camera_edge import private_dir
from camera_edge.decoder import HEIGHT, MAX_AGE_NS, WIDTH

from .config import Plan, integer
from .frames import Sample
from .inference import mask
from .snapshot import check_peer, read_line, scope, serve_snapshot
from .types import Track

type Bounds = tuple[float, float, float, float, int]  # 归一化 xyxy 和机位内临时展示号。
_SOCKET = "traffic-analysis.sock"  # 不与热度、采集订阅共用监听线程。
_LEASE_NS = 1_500_000_000  # 即使每秒只抽一帧，首次请求后也有时间收到新观测。
_LENGTH = WIDTH * HEIGHT * 3  # BGR24，保留推理前已遮挡的原始输入。
_MAX_BOXES = 200  # 与单帧检测上限一致。
_MAX_NUMBER = 999_999  # 浏览器临时标签协议上限，不写入业务库或日志。


class Observation(TypedDict):
    """当前实际观测的展示证据，不包含推测位置或业务计量资格。"""

    id: int
    evidence: str


class SourceTime(TypedDict):
    """源 PTS 的精确有理数；分子以字符串传输，避免浏览器整数精度损失。"""

    num: str
    den: int


class Tracking(TypedDict):
    """第二版单镜观测协议；编号只在本 segment 内具有连续性。"""

    segment: str
    source: SourceTime
    observations: list[Observation]


def _tracking(value: object, boxes: tuple[Bounds, ...], pts: Fraction) -> Tracking:
    """严格验证第二版元数据及每一个可见框的证据，拒绝无声降级。"""
    if not isinstance(value, dict) or value.keys() != {"segment", "source", "observations"}:
        raise ValueError("分析观测元数据字段不符")
    segment, source, observations = value["segment"], value["source"], value["observations"]
    if not isinstance(segment, str) or re.fullmatch(r"[A-Za-z0-9:._-]{1,192}", segment) is None:
        raise ValueError("分析代次无效")
    if (not isinstance(source, dict) or source.keys() != {"num", "den"}
            or source["num"] != str(pts.numerator) or type(source["den"]) is not int
            or source["den"] != pts.denominator):
        raise ValueError("分析源时间不匹配")
    if not isinstance(observations, list) or len(observations) != len(boxes):
        raise ValueError("分析观测与框不匹配")
    result: list[Observation] = []
    for item in observations:
        if (not isinstance(item, dict) or item.keys() != {"id", "evidence"}
                or type(item["id"]) is not int or item["evidence"] not in ("strong", "weak")):
            raise ValueError("分析观测证据无效")
        result.append(Observation(id=item["id"], evidence=item["evidence"]))
    ids = {item["id"] for item in result}
    if len(ids) != len(result) or ids != {box[4] for box in boxes}:
        raise ValueError("分析观测编号不匹配")
    return Tracking(segment=segment, source=SourceTime(num=source["num"], den=source["den"]), observations=result)


@dataclass(frozen=True, slots=True)
class AnalysisFrame:
    """同一次观测的采样游标、原始源 PTS 和匿名可见框。仅对时的订阅不带图像。"""

    frame: Sample
    boxes: tuple[Bounds, ...] = field(repr=False)
    tracking: Tracking = field(repr=False)


@dataclass(slots=True)
class _Lease:
    """每机位一个覆盖写槽位。图像订阅独立到期，原帧率叠加无需续订像素。"""

    epoch: str
    until: int = 0
    image_until: int = 0
    latest: AnalysisFrame | None = None
    streams: dict[int, bool] = field(default_factory=dict)  # 每条本机长连接的通知描述符及图像需求。
    segment: str = field(default_factory=lambda: uuid4().hex)

    def active(self, now: int) -> bool:
        """长连接由断开事件回收，短请求沿用租期。

        :param now: 当前单调纳秒。
        :returns: 是否仍有订阅。
        """
        return bool(self.streams) or now < self.until

    def images(self, now: int) -> bool:
        """只有同帧 JPEG 订阅需要保留遮挡图像。

        :param now: 当前单调纳秒。
        :returns: 是否仍需要下一帧像素。
        """
        return now < self.image_until or any(self.streams.values())

    def notify(self) -> None:
        """仅递增 Linux 事件计数。读取侧一次消费全部通知，取最新值，推理侧不等待网络。"""
        for event in self.streams:
            os.eventfd_write(event, 1)

    def reset(self) -> "_Lease":
        """切断旧帧和进行中的发布，保留同代订阅并通知清屏。

        :returns: 新的空槽位。
        """
        self.notify()
        return _Lease(self.epoch, self.until, self.image_until, streams=self.streams)


def _fresh(sample: Sample, now: int) -> bool:
    """取流至交付的整个过程共用同一帧龄预算。

    :param sample: P0 提供的实时帧。
    :param now: 当前单调纳秒。
    :returns: 帧未降级且尚未过期。
    """
    return not sample.degraded and 0 < sample.received <= now <= sample.received + MAX_AGE_NS


class LiveAnalysis:
    """按源帧为订阅者生成一份不可变快照，只发布当帧可见实测。"""

    def __init__(self, plan: Plan, *, home: Path) -> None:
        """长期计划等操作状态核实后开放，限时计划跟随计划授权。

        :param plan: 本轮生效的授权计划。
        :param home: 机位操作策略所在的私有目录。
        """
        self.plan = plan
        self.home = home if plan.mode == "continuous" else None
        self._lock = Lock()
        self._leases: dict[str, _Lease] = {}
        self._revisions = {} if self.home else dict.fromkeys(plan.channels, "")
        self._masks: dict[str, NDArray[np.bool_]] = {}
        self._metrics = {key: Counter[str]() for key in plan.channels}

    def take_metrics(self) -> dict[str, dict[str, int]]:
        """由分析服务定期收取并清空聚合计数，不记录轨迹号、坐标或图像。

        :returns: 仅含有预览活动的机位及其本周期统计。
        """
        with self._lock:
            result = {key: dict(counts) for key, counts in self._metrics.items() if counts}
            for counts in self._metrics.values():
                counts.clear()
            return result

    def _discard(self, key: str) -> None:
        """持锁撤销旧订阅，唤醒连接处理线程并丢弃全部内容。

        :param key: 已切代、失效或停止的机位。
        """
        lease = self._leases.pop(key, None)
        if lease:
            lease.notify()

    def set_analysis(self, key: str, enabled: bool, revision: str) -> None:
        """移除、暂停或后台快速切换操作时都清空该机位的订阅和结果。

        :param key: 机位标识。
        :param enabled: 采集与分析是否均已启用。
        :param revision: 操作策略和来源文件的联合修订。
        """
        with self._lock:
            if not enabled or self._revisions.get(key) != revision:
                self._discard(key)
            if enabled:
                self._revisions[key] = revision
            else:
                self._revisions.pop(key, None)

    def cut(self, key: str) -> None:
        """丢帧、降级或时钟中断后，不允许重复发布中断前的框。

        :param key: 发生中断的机位标识。
        """
        with self._lock:
            lease = self._leases.get(key)
            if lease:
                self._leases[key] = lease.reset()

    def expire(self, *, closing: bool = False) -> float | None:
        """即使断流或客户端消失，也主动释放历史引用。

        :param closing: 监听已结束时清除全部订阅。
        :returns: 至下次图像或租约到期的秒数，无订阅时不设闹钟。
        """
        now = time.monotonic_ns()
        deadlines: list[int] = []
        with self._lock:
            for key, lease in list(self._leases.items()):
                item = lease.latest
                if closing or not lease.active(now):
                    self._discard(key)
                    continue
                if item and not _fresh(item.frame, now):
                    self._leases[key] = lease.reset()
                    item = None
                elif item and item.frame.pixels and not lease.images(now):
                    lease.latest = replace(item, frame=replace(item.frame, pixels=b""))
                # 无结果时新发布最早也在一个帧龄后失效。新连接会立即唤醒 accept 并重算期限。
                deadlines.append((item.frame.received if item else now) + MAX_AGE_NS + 1)
                deadlines.extend(stamp for stamp in (lease.until, lease.image_until) if stamp > now)
        return max(.001, (min(deadlines) - time.monotonic_ns()) / 1e9) if deadlines else None

    def publish(self, sample: Sample, image: bytes, tracks: list[Track], *, segment: str | None = None) -> None:
        """只接受本次检测已使用的遮挡图。零人帧也要覆盖前一帧的结果。

        :param sample: 经过授权、时序及帧龄核验的源帧。
        :param image: 本次推理实际使用的遮挡后 BGR24 图像。
        :param tracks: 本次单镜跟踪产生的观测。
        :param segment: 引擎的连续轨迹代次；隔离调用使用本订阅代次。
        """
        key, now = sample.channel, time.monotonic_ns()
        with self._lock:
            lease = self._leases.get(key)
            if not lease or not lease.active(now):
                return
            if (sample.epoch != lease.epoch or not _fresh(sample, now) or len(image) != _LENGTH
                    or len(tracks) > _MAX_BOXES):
                self._leases[key] = lease.reset()
                return
        # 遮挡检查仅在已订阅时执行一次。耗时操作不阻塞快照线程，锁外期间截断则丢弃。
        valid = self._filter(key, tracks)
        with self._lock:
            now = time.monotonic_ns()
            if self._leases.get(key) is not lease or not lease.active(now) or not _fresh(sample, now):
                return
            frame = replace(sample, pixels=image if lease.images(now) else b"", boxes=None)
            counts = self._metrics[key]
            counts["frames"] += 1
            counts["excluded"] += len(tracks) - len(valid)
            # 会话内编号从零开始。超出浏览器协议上限时隐藏，禁止回绕导致同号。
            preview = [track for track in valid if track.previewable and track.local_id < _MAX_NUMBER]
            boxes = tuple((x / WIDTH, y / HEIGHT, r / WIDTH, b / HEIGHT, track.local_id + 1)
                          for track in preview
                          for x, y, r, b in (track.box,))
            counts["shown"] += len(boxes)
            counts["weak_shown"] += sum(track.evidence == "weak" for track in preview)
            counts["unobserved_hidden"] += sum(not track.previewable for track in valid)
            counts["id_overflow"] += sum(track.previewable and track.local_id >= _MAX_NUMBER for track in valid)
            tracking = _tracking(Tracking(segment=segment or lease.segment,
                                          source=SourceTime(num=str(sample.pts.numerator), den=sample.pts.denominator),
                                          observations=[Observation(id=t.local_id + 1, evidence=t.evidence)
                                                        for t in preview]), boxes, sample.pts)
            lease.latest = AnalysisFrame(frame, boxes, tracking=tracking)
            lease.notify()

    def _filter(self, key: str, tracks: list[Track]) -> list[Track]:
        """在发布之前抑制异常框和与隐私遮挡相交的观测。

        :param key: 机位标识。
        :param tracks: 本次跟踪器输出，含弱观测。
        :returns: 允许参与预览的已确认实测。
        """
        channel = self.plan.channels[key]
        if channel.exclude and key not in self._masks:
            coverage = mask(channel, b"\x01" * _LENGTH)
            self._masks[key] = np.frombuffer(coverage, np.uint8).reshape(HEIGHT, WIDTH, 3)[:, :, 0] == 0
        blocked = self._masks.get(key)
        valid: dict[int, Track] = {}
        for track in tracks:
            x1, y1, x2, y2 = track.box
            if (track.local_id < 0 or not 0 < track.score <= 1
                    or not (0 <= x1 < x2 <= WIDTH and 0 <= y1 < y2 <= HEIGHT)):
                continue
            if blocked is not None and blocked[int(y1):math.ceil(y2) + 1, int(x1):math.ceil(x2) + 1].any():
                continue
            if track.local_id not in valid or valid[track.local_id].score < track.score:
                valid[track.local_id] = track
        return list(valid.values())

    def _lease(self, key: str, epoch: str, revision: str) -> _Lease:
        """持锁核验机位操作及来源代次，所有读取模式共用一个发布槽位。

        :param key: 机位标识。
        :param epoch: 来自 P0 的来源代次。
        :param revision: 当前机位操作修订。
        :returns: 本轮有效的发布槽位。
        """
        if self._revisions.get(key) != revision:
            self._discard(key)
            raise BlockingIOError("等待机位分析状态复核")
        lease = self._leases.get(key)
        if not lease or lease.epoch != epoch or not lease.active(time.monotonic_ns()):
            self._discard(key)
            lease = self._leases[key] = _Lease(epoch)
        return lease

    def subscribe(self, key: str, epoch: str, image: bool) -> int:
        """注册一个只读长连接，初值触发一次当前快照或等待状态。

        :param key: 授权机位。
        :param epoch: 已核对的采集代次。
        :param image: 是否订阅分析图像。
        :returns: 连接专属的非阻塞通知描述符。
        """
        revision = _revision(self.home, key) if self.home else ""
        with self._lock:
            lease = self._lease(key, epoch, revision)
            event = os.eventfd(1, os.EFD_NONBLOCK | os.EFD_CLOEXEC)
            lease.streams[event] = image
            return event

    def unsubscribe(self, key: str, event: int) -> None:
        """断开即释放对应订阅，最后一个图像订阅离开时清除像素。

        :param key: 授权机位。
        :param event: 待回收连接的通知描述符。
        """
        with self._lock:
            os.close(event)
            lease = self._leases.get(key)
            if not lease or event not in lease.streams:
                return
            del lease.streams[event]
            now = time.monotonic_ns()
            if not lease.active(now):
                self._discard(key)
            elif lease.latest and not lease.images(now):
                lease.latest = replace(lease.latest, frame=replace(lease.latest.frame, pixels=b""))

    def take(self, key: str, event: int) -> AnalysisFrame | None:
        """合并待处理通知，只取同一授权修订下的最新实测，授权变化时不重建租约。

        :param key: 授权机位。
        :param event: 本次已触发的通知描述符。
        :returns: 待交付的观测或清屏状态。
        :raises BlockingIOError: 代次、授权或机位状态变更。
        """
        revision = _revision(self.home, key) if self.home else ""
        with self._lock:
            os.eventfd_read(event)
            lease = self._leases.get(key)
            if not lease or event not in lease.streams or self._revisions.get(key) != revision:
                raise BlockingIOError("分析订阅已终止")
            item = lease.latest
            if not item or not _fresh(item.frame, time.monotonic_ns()):
                return None
            if lease.streams[event]:
                return item if item.frame.pixels else None
            return replace(item, frame=replace(item.frame, pixels=b""))

    def read(self, key: str, epoch: str, image: bool) -> AnalysisFrame | None:
        """续订且立即返回，禁止为等待下一帧阻塞监控或分析。切代后须等待新观测。

        :param key: 已核验的机位标识。
        :param epoch: 桥接端从 P0 核对的当前代次。
        :param image: 是否需要同帧图像。
        :returns: 同代有效观测，尚未同步时返回空值。
        :raises BlockingIOError: 机位处于暂停或等待复核状态。
        """
        revision = _revision(self.home, key) if self.home else ""
        now = time.monotonic_ns()
        with self._lock:
            lease = self._lease(key, epoch, revision)
            lease.until = now + _LEASE_NS
            if image:
                lease.image_until = lease.until
            item = lease.latest
        if not item or (image and not item.frame.pixels) or not _fresh(item.frame, now):
            return None
        if self.home and _revision(self.home, key) != revision:
            raise BlockingIOError("机位分析状态已改变")
        with self._lock:
            now = time.monotonic_ns()
            if self._leases.get(key) is not lease or not lease.active(now):
                return None
            # 策略复核期间若被同租约的新观测替换，直接取一次最新快照，避免错误清屏。
            latest = lease.latest
            if not latest or not _fresh(latest.frame, now) or (image and not latest.frame.pixels):
                return None
            if latest.frame.seq != item.frame.seq:
                self._metrics[key]["read_replaced"] += 1
            return latest if image else replace(latest, frame=replace(latest.frame, pixels=b""))


def _request(plan: Plan, channel: str, epoch: str, image: bool) -> dict[str, object]:
    """同代次允许原画幅只取时序和框，帧号不跨采样轨共享。

    :param plan: 当前授权计划。
    :param channel: 机位标识。
    :param epoch: 来源代次。
    :param image: 是否一并请求图像。
    :returns: 与当前授权范围绑定的请求字段。
    """
    if (not plan.active(time.time()) or not isinstance(epoch, str) or not epoch.isalnum()
            or len(epoch) > 64 or type(image) is not bool):
        raise PermissionError("未授权的分析预览")
    return dict(scope(plan, channel), epoch=epoch, image=image)


def _send(connection: socket.socket, request: dict[str, object], item: AnalysisFrame | None) -> None:
    """快照与持续订阅共用同一套含作用域的有界帧格式。

    :param connection: 已完成同账号核验的连接。
    :param request: 当前授权及来源代次。
    :param item: 当前实测或等待状态。
    """
    if item is None:
        connection.sendall(b'{"waiting":true}\n')
        return
    frame = item.frame
    header = json.dumps({
        "scope": request, "seq": frame.seq, "num": frame.pts.numerator, "den": frame.pts.denominator,
        "utc": frame.utc, "received": frame.received, "boxes": item.boxes,
        "analysisVersion": 2, "tracking": item.tracking,
    }, separators=(",", ":"), allow_nan=False).encode()
    connection.sendall(header + b"\n")
    if frame.pixels:
        connection.sendall(frame.pixels)


@contextmanager
def serve_analysis(runtime: Path, live: LiveAnalysis, allowed: Callable[[], bool]) -> Iterator[None]:
    """复用已有本机监听和鉴权。持续订阅独占有界的写线程，短请求仍可获取一次快照。

    :param runtime: 与 P0 共用的私有运行目录。
    :param live: 本次运行独享的预览槽位。
    :param allowed: 当前分析任务是否仍获授权。
    :yields: 监听已就绪，可开始推理。
    """
    # 每路分别允许原画幅叠框与同帧预览，并为桥接重连预留一组连接。
    capacity = 4 * len(live.plan.channels)
    slots = BoundedSemaphore(capacity)

    def stream(connection: socket.socket, request: dict[str, object], key: str, event: int) -> None:
        """阻塞等待发布、断开或授权时段结束，写超时只释放本订阅。

        :param connection: 从监听线程转交的已授权连接。
        :param request: 本次订阅的固定范围。
        :param key: 订阅机位。
        :param event: 槽位变更通知。
        """
        try:
            with connection:
                connection.settimeout(.5)
                ready = select.poll()
                ready.register(event, select.POLLIN)
                ready.register(connection, select.POLLIN)
                previous: str | None = None
                while True:
                    end = live.plan.end
                    timeout = None if end is None else max(0, min(2**31 - 1, math.ceil((end - time.time()) * 1000)))
                    events = ready.poll(timeout)
                    if not events or any(fd != event for fd, _ in events):
                        return
                    item = live.take(key, event)
                    if not allowed() or not live.plan.active(time.time()):
                        return
                    cursor = item.frame.cursor if item else ""
                    if cursor != previous:
                        _send(connection, request, item)
                        previous = cursor
        except OSError:
            # 订阅撤销、对端断开和发送超时均在此回收，不影响其他订阅。
            return
        finally:
            live.unsubscribe(key, event)
            slots.release()

    def respond(connection: socket.socket) -> None:
        """单次核对计划、机位和源代次。订阅成功后原始请求连接交由专属线程管理。

        :param connection: 已核验同账号的请求。
        """
        try:
            request = read_line(connection, 1024)
            key, epoch, image = (request.get(name) for name in ("channel", "epoch", "image"))
            subscribe = request.pop("subscribe", False)
            if (not allowed() or not isinstance(key, str) or not isinstance(epoch, str) or not isinstance(image, bool)
                    or not isinstance(subscribe, bool) or request != _request(live.plan, key, epoch, image)):
                raise PermissionError("分析预览未获授权")
            if subscribe:
                if not slots.acquire(blocking=False):
                    raise BlockingIOError("分析预览订阅已满")
                try:
                    event = live.subscribe(key, epoch, image)
                except OSError:
                    slots.release()
                    raise
                try:
                    workers.submit(stream, connection.dup(), request, key, event)
                except (OSError, RuntimeError):
                    live.unsubscribe(key, event)
                    slots.release()
                    raise
                return
            item = live.read(key, epoch, image)
            if not allowed() or not live.plan.active(time.time()):
                raise PermissionError("分析预览授权已结束")
            _send(connection, request, item)
        except BlockingIOError:
            connection.sendall(b'{"paused":true}\n')
        except (PermissionError, ValueError, RecursionError):
            connection.sendall(b'{"denied":true}\n')

    with ThreadPoolExecutor(capacity, thread_name_prefix="analysis") as workers:
        try:
            with serve_snapshot(runtime, _SOCKET, respond, expire=live.expire):
                yield
        finally:
            # 先关闭监听，再唤醒所有订阅。此后没有新连接能阻塞线程池退出。
            live.expire(closing=True)


def _box(value: object) -> Bounds:
    """按归一化矩形验证响应，拒绝异常浮点数及多余字段。

    :param value: 快照中的一个候选矩形。
    :returns: 通过校验的坐标和展示号。
    """
    if (not isinstance(value, list) or len(value) != 5 or any(type(v) not in (int, float) for v in value)
            or type(value[4]) is not int or not 0 <= value[4] <= _MAX_NUMBER
            or not (0 <= value[0] < value[2] <= 1 and 0 <= value[1] < value[3] <= 1)):
        raise ValueError("分析框无效")
    return value[0], value[1], value[2], value[3], value[4]


def _header(line: bytes, request: dict[str, object]) -> dict[str, object] | None:
    """确认响应与当前订阅完全匹配，再允许解析可选的图像负载。

    :param line: 单行 JSON 编码的帧头。
    :param request: 本次已核对的作用域。
    :returns: 实测元数据或等待状态。
    """
    if not line.endswith(b"\n"):
        raise ConnectionError("分析订阅已断开")
    header = json.loads(line)
    if not isinstance(header, dict) or header.get("denied"):
        raise PermissionError("预览授权不可用")
    if header.get("paused"):
        raise BlockingIOError("当前机位分析已暂停")
    if header.get("waiting"):
        return None
    if header.get("scope") != request:
        raise PermissionError("预览通道或修订不匹配")
    return header


def _decode(plan: Plan, channel: str, epoch: str, header: dict[str, object], pixels: bytes) -> AnalysisFrame | None:
    """核验帧范围、代次、接收时间及归一化坐标，避免慢连接补发过期帧。

    :param plan: 当前计划。
    :param channel: 受权机位。
    :param epoch: 已核对的来源代次。
    :param header: 当前帧元数据。
    :param pixels: 图像订阅的同帧遮挡图。
    :returns: 本帧实测或过期状态。
    """
    required = {"scope", "seq", "num", "den", "utc", "received", "boxes", "analysisVersion", "tracking"}
    if header.keys() != required:
        raise ValueError("分析协议字段不符")
    version = header.get("analysisVersion")
    if type(version) is not int or version != 2:
        raise ValueError("不支持的分析协议版本")
    utc, boxes = header.get("utc"), header.get("boxes")
    if (not isinstance(utc, (int, float)) or not plan.active(utc)
            or not isinstance(boxes, list) or len(boxes) > _MAX_BOXES):
        raise ValueError("分析预览字段无效")
    sample = Sample(channel, epoch, integer(header.get("seq"), 1, 2**63 - 1),
                    Fraction(integer(header.get("num"), -2**95, 2**95), integer(header.get("den"), 1, 2**31)),
                    utc, integer(header.get("received"), 1, 2**63 - 1), pixels=pixels)
    if not plan.active(time.time()):
        raise PermissionError("分析预览已到期")
    if not _fresh(sample, time.monotonic_ns()):
        return None
    bounds = tuple(_box(box) for box in boxes)
    if len({box[4] for box in bounds}) != len(bounds):
        raise ValueError("分析框编号重复")
    tracking = _tracking(header["tracking"], bounds, sample.pts)
    return AnalysisFrame(sample, bounds, tracking)


async def stream_analysis(runtime: Path, plan: Plan, channel: str, epoch: str, *,
                          image: bool = False) -> AsyncGenerator[AnalysisFrame | None]:
    """订阅一次当前状态，随后只接收变更。取消、异常或关闭迭代器均立即断开。

    :param runtime: 本机私有运行目录。
    :param plan: 监控桥当次核对的计划。
    :param channel: 订阅机位。
    :param epoch: 当前 P0 播放来源代次。
    :param image: 是否需要同帧遮挡图。
    :yields: 新的有效实测，等待或清屏为 None，实测空场有空框列表。
    """
    private_dir(runtime)
    request = _request(plan, channel, epoch, image)
    async with asyncio.timeout(1):
        reader, writer = await asyncio.open_unix_connection(runtime / _SOCKET, limit=32768)
    try:
        check_peer(writer.get_extra_info("socket"))
        writer.write(json.dumps(dict(request, subscribe=True)).encode() + b"\n")
        async with asyncio.timeout(1):
            await writer.drain()
            line = await reader.readline()
        while True:
            header = _header(line, request)
            if header is None:
                yield None
            else:
                async with asyncio.timeout(1):
                    pixels = await reader.readexactly(_LENGTH) if image else b""
                yield _decode(plan, channel, epoch, header, pixels)
                del pixels
            line = await reader.readline()
    finally:
        writer.close()
        await writer.wait_closed()


def read_analysis(runtime: Path, plan: Plan, channel: str, epoch: str, *, image: bool = True) -> AnalysisFrame | None:
    """监控桥读取一条同帧结果，真实空场返回带空框列表的有效帧。

    :param runtime: 与 P0 共用的私有运行目录。
    :param plan: 监控桥当次生效的授权计划。
    :param channel: 机位标识。
    :param epoch: 从 P0 最新有效帧获得的来源代次。
    :param image: 同帧预览需要图像，原画幅对时只取时间及框。
    :returns: 通过校验的最新结果，等待同步时返回空值。
    :raises PermissionError: 计划无效或与当前分析服务不一致。
    :raises BlockingIOError: 机位已暂停或等待策略复核。
    """
    private_dir(runtime)
    request = _request(plan, channel, epoch, image)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(.5)
        connection.connect(str(runtime / _SOCKET))
        check_peer(connection)
        connection.sendall(json.dumps(request).encode() + b"\n")
        with connection.makefile("rb") as reader:
            header = _header(reader.readline(32768), request)
            if header is None:
                return None
            pixels = reader.read(_LENGTH) if image else b""
    if image and len(pixels) != _LENGTH:
        raise OSError("同帧分析图像不完整")
    return _decode(plan, channel, epoch, header, pixels)
