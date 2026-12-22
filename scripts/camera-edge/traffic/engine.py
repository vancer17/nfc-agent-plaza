"""单店分析流水线。实时及离线均按源时间驱动跟踪，跨镜失败不会撤销单镜观测。"""

import json
import logging
import math
import time
from collections import deque
from collections.abc import Callable
from dataclasses import replace
from fractions import Fraction
from typing import TextIO
from uuid import uuid4

import cv2

from camera_edge import MAX_AGE_NS

from .aggregate import Meter
from .analysis import LiveAnalysis
from .association import Association
from .config import Plan
from .frames import Sample
from .inference import Detector, mask, standard_image
from .live import LiveHeat
from .store import Store
from .tracking import ByteTracker
from .types import HIGH_CONFIDENCE

_LOG = logging.getLogger(__name__)


class _Stream:
    """不持有历史视频，只保留同路的时钟锚点、跟踪器和至多一秒的累计量。"""

    def __init__(self, meter: Meter, association: Association | None, analysis: LiveAnalysis | None,
                 run_id: str) -> None:
        """重启后保留持久游标，所有运动状态从空开始。

        :param meter: 单机位的正式计量与持久化边界。
        :param association: 可选的跨机位交接。
        :param analysis: 仅在订阅时发布同帧观测。
        :param run_id: 进程启动命名空间，避免同采集代次内重启后复用显示身份。
        """
        self.meter = meter
        self.channel = meter.channel
        self.association = association
        self.analysis = analysis
        self.tracker: ByteTracker | None = None
        self.origin = Fraction(0)
        self.anchor = 0.
        self.pts: Fraction | None = None
        self.ready = 0.
        self.epoch = ""
        self.run_id = run_id
        self.last_at: float | None = None
        self.contiguous = False
        self.max_gap = max(.5, 3 / self.channel.fps)
        self.generation = 0
        self.latency: deque[float] = deque(maxlen=512)
        self.metrics = dict.fromkeys((
            "submitted", "frames", "empty", "unconfirmed_frames", "weak_only_frames", "visible_frames",
            "detections", "weak", "confirmed", "visible",
            "soft_gaps", "segment_resets",
        ), 0)

    def cut(self) -> None:
        """清理旧代次和在途候选。互不相关的机位故障不影响正在交接的两路。"""
        self.meter.cut()
        if self.analysis:
            self.analysis.cut(self.channel.key)
        if self.association and self.channel.key in self.association.route.channels:
            self.association.reset()
        self.tracker = None
        self.pts = None
        self.epoch = ""
        self.contiguous = False

    def gap(self, at: float) -> None:
        """业务缺测暂停计量与预览；同来源的原生跟踪记忆按下次源 PTS 自行过期。"""
        self.meter.gap(at)
        if self.analysis:
            self.analysis.cut(self.channel.key)
        if self.association and self.channel.key in self.association.route.channels:
            self.association.reset()
        self.contiguous = False
        self.metrics["soft_gaps"] += 1

    def missing(self, at: float, reason: str) -> None:
        """显式缺测不提交空目标；时钟失信才撤销原生跟踪段。"""
        hard = reason in ("clock", "reset", "invalid")
        if hard:
            self.cut()
            self.metrics["segment_resets"] += 1
        if self.last_at is not None and at < self.last_at:
            # 授权撤销必须立即生效，即使墙钟暂时落后于已经接受的源时间映射；
            # 仅停止推进统计时间，不能因此忽略身份边界。
            if hard:
                self.meter.quality[reason] += 1
            return
        if not hard:
            self.gap(at)
        self.meter.advance(at)
        if self.meter.accepts(at):
            self.meter.quality[reason] += 1

    def time_of(self, sample: Sample) -> tuple[float, bool]:
        """同代可信源时间保持锚点；正向缺口交给原生 MOT 的秒预算。"""
        at = self.anchor + float(sample.pts - self.origin)
        broken = self.pts is not None and (
            sample.epoch != self.epoch or sample.pts <= self.pts
            or sample.utc <= self.ready
            or abs(sample.utc - at) > self.max_gap)
        if broken:
            self.cut()
            self.metrics["segment_resets"] += 1
        if self.pts is None:
            self.anchor, self.origin, at = sample.utc, sample.pts, sample.utc
            self.epoch = sample.epoch
            self.generation += 1
        return at, broken

    def process(self, sample: Sample, detector: Detector | None, overwritten: int,
                allowed: Callable[[], bool] | None, overloaded: bool, pause_link: bool) -> None:
        """每个有效采样只检测、跟踪一次，提交前复核授权及帧龄。

        :param sample: 当前机位的源帧或离线标准坐标候选。
        :param detector: 像素输入使用的共享检测器。
        :param overwritten: 消费前被同路新样本覆盖的帧数。
        :param allowed: 订阅、推理返回及提交时核验本次授权和采集代次的回调。
        :param overloaded: 资源降档时记缺测。
        :param pause_link: 仅暂停跨镜交接。
        :raises PermissionError: 授权或采集代次已失效，本次结果不推进业务游标。
        """
        m = self.meter
        epoch, _, seq = m.cursor.partition(".")
        current = epoch == sample.epoch
        if (current and (sample.seq <= int(seq) or sample.pts == self.pts)) or (m.cursor and sample.utc <= self.ready):
            return
        if sample.utc < m.second - self.max_gap or (m.end is not None and sample.utc >= m.end):
            return

        def authorize() -> None:
            """写入线程持有唯一在途样本，拒绝授权已撤销或已换代的结果。

            :raises PermissionError: 采集代次、计划或机位授权变更。
            """
            if allowed and not allowed():
                self.cut()
                raise PermissionError("分析授权或采集代次已变更")

        def fresh() -> bool:
            """统一实时帧在推理前后及提交前的时效预算。

            :returns: 结果是否仍在允许的帧龄内，离线输入无实时期限。
            """
            return not sample.received or 0 <= time.monotonic_ns() - sample.received <= MAX_AGE_NS

        authorize()
        previous_pts, previous_ready = self.pts, self.ready
        at, broken = self.time_of(sample)
        if self.last_at is not None and at <= self.last_at:
            # 重新锚定的 UTC 可能早于先前映射值。拒绝这一观测，不能把倒退时间
            # 送进 Rules，也不能用 max() 伪造一个稍后的观测时刻。
            self.cut()
            self.metrics["segment_resets"] += 1
            m.gap(self.last_at)
            m.quality["clock"] += 1
            m.cursor, self.ready = sample.cursor, sample.utc
            return
        if not m.accepts(at):
            return
        source_gap = not broken and previous_pts is not None and (
            sample.pts - previous_pts > self.max_gap + 1e-6
            or sample.utc - previous_ready > self.max_gap + 1e-6)
        if source_gap:
            self.gap(at)

        def record(reason: str = "", *, reset_tracker: bool = False) -> None:
            """两端观测都成功后才允许向前积分，失败时先截断再提交前一秒。

            :param reason: 空串表示正常观测，其余为缺测原因。
            """
            if reason:
                if reset_tracker:
                    self.cut()
                    self.metrics["segment_resets"] += 1
                else:
                    self.gap(at)
            complete = m.advance(at, contiguous=self.contiguous)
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
            self.ready, self.last_at = sample.utc, at
            if not reset_tracker:
                self.pts = sample.pts
            self.contiguous = not reason

        if not fresh():
            return record("late")
        if sample.degraded or overloaded:
            return record("degraded")
        elapsed = float(sample.pts - self.origin)
        try:
            if detector is None:
                if sample.boxes is None or sample.native or sample.detail or sample.received:
                    raise ValueError("离线检测输入须为标准坐标候选")
                boxes = list(sample.boxes)
                image = mask(self.channel, sample.pixels) if sample.pixels else None
            else:
                if not sample.native or sample.detail or sample.boxes is not None:
                    raise ValueError("整帧分析只接受原画幅图像")
                masked = mask(self.channel, sample.pixels, native=True)
                self.metrics["submitted"] += 1
                boxes = detector.detect(masked, size=self.channel.size)
                # 插件已经还原并映射框。这里只缩放供预览和交接的同帧图像。
                image = standard_image(self.channel, masked) if self.analysis or self.association else None
                sample = replace(sample, pixels=b"", native=False)
        except (RuntimeError, ValueError, ArithmeticError, OSError, cv2.error):
            authorize()
            if not m.quality["failed"]:
                _LOG.exception("整帧检测失败，暂停该次观测")
            return record("failed")

        authorize()
        if not fresh():
            return record("late")
        try:
            if self.tracker is None:
                self.tracker = ByteTracker(self.channel)
            tracks = self.tracker.update(elapsed, boxes)
        except (RuntimeError, ValueError, ArithmeticError, cv2.error):
            authorize()
            if not m.quality["failed"]:
                _LOG.exception("单镜跟踪失败，截断该路")
            return record("failed", reset_tracker=True)
        authorize()
        if not fresh():
            # 原生更新已执行，无法安全撤销。清除该实例以免被拒绝的迟到观测
            # 继续参与后续身份关联；推理前后的普通缺测仍保留原生状态。
            return record("late", reset_tracker=True)
        record()
        if detector is not None:
            visible = sum(t.countable for t in tracks)
            # 每个成功样本只归一类。有候选但未交付轨迹也可能是隐私过滤，不能推断为换号。
            if not boxes:
                outcome = "empty"
            elif not tracks:
                outcome = "unconfirmed_frames"
            elif not visible:
                outcome = "weak_only_frames"
            else:
                outcome = "visible_frames"
            self.metrics["frames"] += 1
            self.metrics[outcome] += 1
            self.metrics["detections"] += len(boxes)
            self.metrics["weak"] += sum(box[4] < HIGH_CONFIDENCE for box in boxes)
            self.metrics["confirmed"] += len(tracks)
            self.metrics["visible"] += visible
        m.observe(at, tracks)
        if self.analysis:
            if image is None or m.quality["invalid"]:
                self.analysis.cut(self.channel.key)
            else:
                self.analysis.publish(sample, image, tracks,
                                      segment=f"{sample.epoch}:{self.run_id}:{self.generation}")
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
                 audit: TextIO | None = None, *, live: LiveHeat | None = None,
                 analysis: LiveAnalysis | None = None) -> None:
        """绑定脚点规则的正式计划，可选跨镜模型不可用时保留单镜。

        :param plan: 已校验的门店计量计划。
        :param store: 当前进程独占写入的统计仓储。
        :param detector: 原画幅共享检测器，只有离线框回放可以省略。
        :param audit: 离线对账记录。
        :param live: 已提交热度的发布端。
        :param analysis: 实测预览的发布端。
        """
        self.plan, self.store, self.detector = plan, store, detector
        self.analysis = analysis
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
        run_id = uuid4().hex
        self.streams = {
            key: _Stream(Meter(c, store, plan.start, plan.end, audit, live=live), self.association,
                         analysis, run_id)
            for key, c in plan.channels.items()
        }

    def push(self, sample: Sample, *, overwritten: int = 0, allowed: Callable[[], bool] | None = None,
             overloaded: bool = False, pause_link: bool = False) -> None:
        """实时与回放共用同一条按机位分发的处理路径。

        :param sample: 带源时钟的样本。
        :param overwritten: 订阅期间被覆盖的样本数。
        :param allowed: 分析窗口及配置授权复核。
        :param overloaded: 是否因过载停止计量。
        :param pause_link: 是否暂停跨镜交接。
        :raises ValueError: 样本不属于本次授权计划。
        """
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
