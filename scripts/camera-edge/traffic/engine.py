"""单店分析流水线。实时及离线均按源时间驱动跟踪，跨镜失败不会撤销单镜观测。"""

import json
import logging
import math
import time
from collections import deque
from collections.abc import Callable
from fractions import Fraction
from typing import TextIO

import cv2

from camera_edge.decoder import MAX_AGE_NS

from .aggregate import Meter
from .association import Association
from .config import Plan
from .frames import Sample
from .inference import Detector, Tracker, mask
from .live import LiveHeat
from .store import Store

_LOG = logging.getLogger(__name__)


class _Stream:
    """不持有历史视频，只保留同路的时钟锚点、跟踪器和至多一秒的累计量。"""

    def __init__(self, meter: Meter, association: Association | None) -> None:
        """重启后保留持久游标，所有运动状态从空开始。"""
        self.meter = meter
        self.channel = meter.channel
        self.association = association
        self.tracker: Tracker | None = None
        self.origin = Fraction(0)
        self.anchor = 0.
        self.pts: Fraction | None = None
        self.ready = 0.
        self.max_gap = max(.5, 3 / self.channel.fps)
        self.generation = 0
        self.latency: deque[float] = deque(maxlen=512)

    def cut(self) -> None:
        """清理旧代次和在途候选。互不相关的机位故障不影响正在交接的两路。"""
        self.meter.cut()
        if self.association and self.channel.key in self.association.route.channels:
            self.association.reset()
        self.tracker = None
        self.pts = None

    def missing(self, at: float, reason: str) -> None:
        """显式缺测或超时截断，缺测不能向跟踪器提交空目标。"""
        self.cut()
        self.meter.advance(at)
        if self.meter.accepts(at):
            self.meter.quality[reason] += 1

    def time_of(self, sample: Sample) -> tuple[float, bool]:
        """把源 PTS 差映射到 UTC，单调性、切代、长跳和漂移任一不可靠均重建锚点。"""
        epoch = self.meter.cursor.partition(".")[0]
        at = self.anchor + float(sample.pts - self.origin)
        broken = self.pts is not None and (
            sample.epoch != epoch or not 0 < sample.pts - self.pts <= self.max_gap + 1e-6
            or not 0 < sample.utc - self.ready <= self.max_gap + 1e-6
            or abs(sample.utc - at) > self.max_gap)
        if broken:
            self.cut()
        if self.pts is None:
            self.anchor, self.origin, at = sample.utc, sample.pts, sample.utc
            self.generation += 1
        return at, broken

    def process(self, sample: Sample, detector: Detector | None, overwritten: int,
                allowed: Callable[[], bool] | None, overloaded: bool, pause_link: bool) -> None:
        """仅接受同代前进的新样本。提交时再核对授权和帧龄，迟到结果截断并丢弃。"""
        m = self.meter
        epoch, _, seq = m.cursor.partition(".")
        current = epoch == sample.epoch
        if current and sample.seq <= int(seq):
            return
        if sample.utc < m.second - self.max_gap or (m.end is not None and sample.utc >= m.end):
            return
        at, broken = self.time_of(sample)
        if not m.accepts(at):
            return

        def record(reason: str = "") -> None:
            """两端观测都成功后才允许向前积分，失败时先截断再提交前一秒。"""
            if reason:
                self.cut()
            complete = m.advance(at, contiguous=self.pts is not None)
            if not complete and self.association and self.channel.key in self.association.route.channels:
                self.association.reset()
            m.cursor = sample.cursor
            q = m.quality
            if current:
                q["dropped"] += max(0, sample.seq - int(seq) - 1 - overwritten)
            q["overwritten"] += overwritten
            if broken:
                q["reset"] += 1
            if reason != "late":
                q["supplied_frames"] += 1
            if reason == "degraded":
                q["degraded"] = 1
                q["source_degraded"] |= int(sample.degraded)
                q["overloaded"] += int(overloaded)
            elif reason:
                q[reason] += 1

        if sample.received and not 0 <= time.monotonic_ns() - sample.received <= MAX_AGE_NS:
            return record("late")
        if sample.degraded or overloaded:
            return record("degraded")
        try:
            image = mask(self.channel, sample.pixels) if sample.pixels else None
            if sample.boxes is not None:
                boxes = list(sample.boxes)
            elif detector is not None and image is not None:
                boxes = detector.detect(image)
            else:
                raise ValueError("缺少检测输入")
            if self.tracker is None:
                self.tracker = Tracker(self.channel)
            tracks = self.tracker.update(float(sample.pts - self.origin), boxes)
        except (RuntimeError, ValueError, ArithmeticError, cv2.error):
            if not m.quality["failed"]:
                _LOG.exception("人体检测或跟踪失败，截断该路")
            return record("failed")
        if allowed and not allowed():
            self.cut()
            raise PermissionError("分析窗口结束或授权配置发生改变")
        if sample.received and time.monotonic_ns() - sample.received > MAX_AGE_NS:
            return record("late")
        record()
        m.observe(at, tracks)
        self.ready, self.pts = sample.utc, sample.pts
        if sample.received:
            self.latency.append((time.monotonic_ns() - sample.received) / 1e6)
        if self.association:
            try:
                self.association.update(self.channel.key, f"{sample.epoch}:{self.generation}",
                                        at, tracks, image, degraded=bool(overwritten or broken or pause_link))
            except (RuntimeError, ValueError, ArithmeticError, cv2.error):
                self.association.reset()
                m.quality["association_failed"] += 1
                _LOG.exception("本次交接无法确认，保留单镜结果")


class Engine:
    """一个数据库写入者、一个共享检测器，每通道持有独立时钟及一套业务规则。"""

    def __init__(self, plan: Plan, store: Store, detector: Detector | None = None,
                 audit: TextIO | None = None, *, live: LiveHeat | None = None) -> None:
        """在首次消费帧前绑定门店计划；可选模型不可用时安全降级为单镜。"""
        self.plan, self.store, self.detector = plan, store, detector
        self.association: Association | None = None
        if plan.route:
            try:
                route = plan.route
                # 只在独立的封闭验收清单中标记交接时刻。无真实身份、轨迹编号或外观向量。
                ties: dict[tuple[str, int], int] = {}

                def mark(side: str, at: float) -> str:
                    """用本段毫秒与同刻序号区分同一画面中的多个案例。"""
                    tick = round((at - plan.start) * 1000)
                    key = (side, tick)
                    ties[key] = ties.get(key, 0) + 1
                    return f"{side}-{tick}-{ties[key]}"

                def review(source: float, arrival: float | None) -> None:
                    """返回去掉机位校正量的原始 UTC，以便标注人员核对原始视频。"""
                    if audit is None:
                        return
                    at = source - route.offset[0]
                    match = None if arrival is None else mark("to", arrival - route.offset[1])
                    print(json.dumps({"key": "link." + ".".join(route.channels), "kind": "link", "at": at,
                                      "case": mark("from", at), "match": match}), file=audit)
                    # 已结算的窗口不会再产生旧端点，回收不再需要的同刻计数。
                    if len(ties) > 4096:
                        cutoff = max(t for _, t in ties) - 180_000
                        for index in list(ties):
                            if index[1] < cutoff:
                                del ties[index]

                self.association = Association(route, review=review if audit is not None else None)
            except (ImportError, OSError, RuntimeError, ValueError):
                _LOG.error("跨镜模型初始化失败，此轮停用交接")
        store.recover()
        self.streams = {key: _Stream(Meter(c, store, plan.start, plan.end, audit, live=live), self.association)
                        for key, c in plan.channels.items()}

    def push(self, sample: Sample, *, overwritten: int = 0, allowed: Callable[[], bool] | None = None,
             overloaded: bool = False, pause_link: bool = False) -> None:
        """实时和回放共用的入口，拒绝计划外样本。"""
        if sample.channel not in self.streams or not self.plan.active(sample.utc):
            raise ValueError("输入不属于当前计划")
        self.streams[sample.channel].process(sample, self.detector, overwritten, allowed, overloaded, pause_link)

    def expire(self, now: float) -> None:
        """无新帧也按计划时间判定超时，留足传输及推理的最大时延。"""
        for stream in self.streams.values():
            if now - stream.ready > stream.max_gap + 1 and now >= stream.meter.second + 2:
                stream.missing(now - 1, "unavailable")

    def finish(self, until: int) -> None:
        """结束当前观测窗口，在最后计划秒提交匿名截断，未运行的未来不计缺测。"""
        for stream in self.streams.values():
            stream.cut()
            stream.meter.advance(until)

    def status(self) -> dict[str, object]:
        """限本地显示最近人数和帧龄，跨镜仅显示累计计数。"""
        channels = {}
        for key, stream in self.streams.items():
            m = stream.meter
            latency = sorted(stream.latency)
            channels[key] = {
                "name": m.label, "version": m.channel.version, "items": m.channel.kinds,
                "current": m.counts.copy() if m.previous and not m.closed and
                0 <= time.time() - m.previous <= stream.max_gap + 1 else None,
                "age_p95_ms": round(latency[math.ceil(.95 * len(latency)) - 1], 2) if latency else None,
            }
        return {"channels": channels, "pending": self.store.pending(),
                "association": self.association.report() if self.association else None,
                "association_failed": bool(self.plan.route and not self.association)}
