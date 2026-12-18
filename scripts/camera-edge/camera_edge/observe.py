"""独立的边缘供帧验收消费者。按固定计划秒统计覆盖率，内存仅保留游标和聚合计数。"""

from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime
from fractions import Fraction
from pathlib import Path
from queue import Full, Queue
from threading import Lock
from time import CLOCK_BOOTTIME, clock_gettime_ns, monotonic_ns, sleep

from .client import request
from .decoder import HEIGHT, MAX_AGE_NS, WIDTH

_SECOND = 1_000_000_000  # 计划窗口的一秒。
_MS = 1_000_000  # 交付延迟的直方图粒度。


class _Coverage:
    """统计单通道或所有通道同时达标的秒数及最长连续缺口。"""

    def __init__(self) -> None:
        """从独立观察进程的起点计数，服务重启不能重置这些计数。"""
        self.valid = self.gap = self.longest = 0

    def tick(self, healthy: bool, count: int = 1) -> None:
        """计入相同结果的连续计划秒，长时间离线或休眠的缺口一次结算。"""
        self.valid += count if healthy else 0
        self.gap = 0 if healthy else self.gap + count
        self.longest = max(self.longest, self.gap)

    def report(self, seconds: int) -> dict[str, object]:
        """按固定分母计算 99.5% 可用率和连续中断不超过 60 秒的门槛。"""
        return {
            "valid_seconds": self.valid, "availability": self.valid / seconds,
            "longest_gap_s": self.longest,
            "passed": self.valid * 1000 >= 995 * seconds and self.longest <= 60,
        }


def _integer(meta: dict[str, object], key: str) -> int:
    """拒绝缺失、布尔或小数形式的协议整数，禁止把损坏的响应当成有效观测。"""
    value = meta.get(key)
    if type(value) is not int:
        raise ValueError(key)
    return value


class _Probe:
    """每通道单独去重并校验帧契约，时间戳只在同一代次内比较。"""

    def __init__(self, key: str, fps: int, source: str | None) -> None:
        """以登记的身份和目标档位验收，保留当前秒及固定大小的延迟直方图。"""
        self.key, self.fps, self.source = key, fps, source
        self.cursor = self.epoch = ""
        self.seq = self.ready = 0
        self.pts = Fraction(0)
        self.count = self.frames = self.reconnects = self.unobserved = 0
        self.errors = self.invalid = self.degraded_seconds = 0
        self.degraded = self.gap = False
        self.latencies = [0] * (MAX_AGE_NS // _MS + 2)
        self.coverage = _Coverage()

    def consume(self, meta: dict[str, object], size: int, now: int) -> None:
        """只计入身份、时间、尺寸和档位可核实的新帧，过龄和不连续单列。"""
        source, epoch, cursor = meta.get("source_id"), meta.get("epoch"), meta.get("cursor")
        base = meta.get("time_base")
        if (meta.get("ok") is not True or meta.get("channel_id") != self.key
                or not isinstance(source, str) or not source
                or self.source is not None and self.source != source
                or not isinstance(epoch, str) or not epoch or not isinstance(cursor, str) or not cursor
                or not isinstance(base, list) or len(base) != 2
                or not all(type(t) is int and t > 0 for t in base)
                or _integer(meta, "configured_fps") != self.fps
                or _integer(meta, "width") != WIDTH or _integer(meta, "height") != HEIGHT
                or meta.get("pixel_format") != "bgr24" or size != WIDTH * HEIGHT * 3):
            raise ValueError("供帧契约不匹配")
        received = _integer(meta, "recv_mono_ns")
        ready = _integer(meta, "ready_mono_ns")
        seq = _integer(meta, "seq")
        pts = _integer(meta, "pts") * Fraction(*base)
        rate = _integer(meta, "fps")
        if not 0 < received <= ready <= now or seq < 1 or not 1 <= rate <= self.fps:
            raise ValueError("时钟或序号无效")
        if cursor == self.cursor:
            if (epoch, seq, pts, ready) != (self.epoch, self.seq, self.pts, self.ready):
                raise ValueError("同一游标的帧标识发生变化")
            return
        if ready <= self.ready:
            raise ValueError("帧就绪时间未推进")
        if epoch == self.epoch:
            if seq <= self.seq or pts <= self.pts:
                raise ValueError("同代帧重复或倒退")
            self.unobserved += seq - self.seq - 1
        elif self.epoch:
            self.reconnects += 1
            self.gap = True
        self.source, self.cursor, self.epoch = source, cursor, epoch
        self.ready, self.seq, self.pts = ready, seq, pts
        self.degraded |= rate != self.fps
        age = now - received
        self.latencies[min((age + _MS - 1) // _MS, len(self.latencies) - 1)] += 1
        if age > MAX_AGE_NS:
            self.gap = True
        else:
            self.count += 1
            self.frames += 1

    def finish_second(self) -> bool:
        """至少交付 80% 的计划新帧且无切代或降档，结束本秒并清理局部状态。"""
        valid = self.count * 5 >= self.fps * 4 and not self.degraded and not self.gap
        self.coverage.tick(valid)
        self.degraded_seconds += int(self.degraded)
        self.count = 0
        self.degraded = self.gap = False
        return valid

    def percentile(self, percent: int) -> int | None:
        """计算向上取整的毫秒分位，1001 表示超过一秒，无观测时返回空值。"""
        rank = (sum(self.latencies) * percent + 99) // 100
        if rank:
            for ms, count in enumerate(self.latencies):
                rank -= count
                if rank <= 0:
                    return ms
        return None

    def report(self, seconds: int) -> dict[str, object]:
        """对完整窗口合并时效、覆盖与协议校验结果，不输出帧或凭据。"""
        stats = self.coverage.report(seconds)
        p95 = self.percentile(95)
        return {
            **stats, "target_fps": self.fps, "frames": self.frames,
            "p95_ms": p95, "p99_ms": self.percentile(99),
            "reconnects": self.reconnects, "invalid": self.invalid, "request_errors": self.errors,
            "unobserved_sequences": self.unobserved, "late_frames": self.latencies[-1],
            "degraded_seconds": self.degraded_seconds,
            "passed": stats["passed"] and self.invalid == 0 and p95 is not None and p95 <= 500,
        }


def observe(runtime: Path, channels: dict[str, int], seconds: int, *,
            sources: dict[str, str] | None = None, progress_every: int | None = None,
            on_progress: Callable[[dict[str, object]], None] | None = None) -> dict[str, object]:
    """并行订阅各通道，按共同的固定计划时间轴验收，服务不可用时继续统计。"""
    if (type(seconds) is not int or seconds < 1 or not 1 <= len(channels) <= 64
            or any(type(rate) is not int or not 1 <= rate <= 10 for rate in channels.values())
            or sources is not None and not channels.keys() <= sources.keys()):
        raise ValueError("验收窗口或通道参数无效")
    if progress_every is not None and (
            type(progress_every) is not int or progress_every < 1 or on_progress is None):
        raise ValueError("进度间隔须为正整数且指定输出方式")
    updates: Queue[dict[str, object] | None] = Queue(maxsize=8)
    probes = [_Probe(key, fps, sources[key] if sources else None) for key, fps in channels.items()]
    paired = _Coverage()
    lock = Lock()
    current = 0
    started = datetime.now(UTC).isoformat()
    # Linux BOOTTIME 包含挂起时间，验收窗口不会因休眠顺延。帧龄只用解码端同源的单调时钟。
    start = clock_gettime_ns(CLOCK_BOOTTIME)
    end = start + seconds * _SECOND

    def summary() -> dict[str, object]:
        """汇总已经结算的计划秒，输出只包含脱敏累计指标的独立快照。"""
        by_channel = {probe.key: probe.report(current) for probe in probes}
        joint = paired.report(current)
        joint["passed"] = joint["passed"] and all(item["passed"] for item in by_channel.values())
        return {"started_utc": started, "channels": by_channel, "paired": joint}

    def publish() -> None:
        """由独立线程串行写进度，终端或磁盘变慢时不阻塞消费线程。"""
        if on_progress is not None:
            while (update := updates.get()) is not None:
                on_progress(update)

    def advance(target: int) -> None:
        """结算完整秒，跨休眠时按进度分界批量补记缺口，不用新帧回填旧窗口。"""
        nonlocal current
        if current >= target:
            return
        good = sum(probe.finish_second() for probe in probes)
        paired.tick(good == len(probes))
        first = current + 1
        while current < target:
            boundary = (current // progress_every + 1) * progress_every if progress_every else target
            until = min(boundary, target)
            skipped = until - max(current, first)
            if skipped:
                for probe in probes:
                    probe.coverage.tick(False, skipped)
                paired.tick(False, skipped)
            current = until
            if progress_every and current == boundary:
                try:
                    updates.put_nowait({**summary(), "elapsed_seconds": current, "planned_seconds": seconds})
                except Full:
                    # 写端长期阻塞只跳过中间报告，累计计数和最终验收不受影响。
                    pass

    def poll(probe: _Probe) -> None:
        """每路独立请求最新游标，停机和无帧时也按计划时间结算进度。"""
        while clock_gettime_ns(CLOCK_BOOTTIME) < end:
            try:
                meta, pixels = request(runtime, probe.key, probe.cursor)
                size = len(pixels)
                del pixels
            except OSError:
                meta = None
            with lock:
                at = clock_gettime_ns(CLOCK_BOOTTIME)
                if at >= end:
                    break
                advance((at - start) // _SECOND)
                delay = 0.015
                if meta is None:
                    probe.errors += 1
                    delay = 0.1
                elif meta.get("ok") is not False or size:
                    try:
                        probe.consume(meta, size, monotonic_ns())
                        delay = min(0.08, 0.6 / probe.fps)
                    except ValueError:
                        probe.invalid += 1
                        probe.gap = True
            sleep(min(delay, max(0, (end - clock_gettime_ns(CLOCK_BOOTTIME)) / _SECOND)))

    with ThreadPoolExecutor(max_workers=len(probes) + int(progress_every is not None)) as pool:
        writer = pool.submit(publish) if progress_every else None
        try:
            for _ in pool.map(poll, probes):
                pass
            advance(seconds)
        finally:
            if writer:
                while not writer.done():
                    try:
                        updates.put(None, timeout=0.1)
                        break
                    except Full:
                        continue
                writer.result()
    result = summary()
    joint = result["paired"]
    assert isinstance(joint, dict)
    return {**result, "seconds": seconds, "full_72h": seconds >= 72 * 3600, "passed": joint["passed"]}
