"""门店监控的只读边界，交付批准列表、遮挡预览、静态标线、匿名同帧结果与聚合热度。"""

import asyncio
import json
import re
import sqlite3
import time
from contextlib import aclosing
from dataclasses import dataclass, field
from pathlib import Path
from threading import Lock
from typing import Literal

import cv2
import numpy as np

from camera_edge import sample_frames
from camera_edge.client import request
from camera_edge.config import private_dir
from camera_edge.decoder import HEIGHT, MAX_AGE_NS, WIDTH
from camera_edge.operations import public_state, read_state
from traffic import mask, stream_analysis
from traffic.analysis import read_analysis
from traffic.config import Channel, load_plan
from traffic.frames import Sample, subscribed
from traffic.guard import PlanGuard
from traffic.heat import read_heat
from traffic.live import read_live_heat

from .timing import Timelines, presentation_window

# 仅允许已验证门店和网关的普通列表请求获知整店维护状态。
type Failure = Literal["unchanged", "unavailable", "denied", "changed", "invalid", "maintenance"]
_CURSOR = re.compile(r"[A-Za-z0-9]{1,64}\.[1-9][0-9]{0,18}")  # 与本机帧代次及正整数序号对应。


@dataclass(frozen=True, slots=True)
class Reply:
    """仅暂存可交付的 JSON 字段和遮挡后的 JPEG，交付前再核验帧龄。"""

    meta: dict[str, object]
    jpeg: bytes = field(default=b"", repr=False)
    received_ns: int = 0

    def wire(self) -> bytes:
        """在写入本机连接时计算实际帧龄，拒绝排队过久的帧。"""
        header = self.meta
        if self.received_ns:
            age = time.monotonic_ns() - self.received_ns
            if not 0 <= age <= MAX_AGE_NS:
                return failure("unavailable").wire()
            header = dict(header, ageMs=age // 1_000_000)
        return json.dumps(header, separators=(",", ":"), allow_nan=False).encode() + b"\n" + self.jpeg


def failure(reason: Failure) -> Reply:
    """构造不含路径、设备信息或异常细节的拒绝响应。"""
    return Reply({"ok": False, "reason": reason})


def _encode(channel: Channel, frame: Sample) -> Reply:
    """按当前版本先遮挡再编码，原始尺寸只用于前端还原比例，不外发原始帧。"""
    image = np.frombuffer(mask(channel, frame.pixels), np.uint8).reshape(HEIGHT, WIDTH, 3)
    ok, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 78])
    if not ok:
        raise ValueError("无法编码预览帧")
    width, height = channel.size
    return Reply({"ok": True, "cursor": frame.cursor, "width": width, "height": height,
                  "length": encoded.size}, encoded.tobytes(), frame.received)


@dataclass(slots=True)
class _Preview:
    """每通道串行核对 P0 游标，所有观看者只共享最新一张已遮挡 JPEG。"""

    lock: Lock = field(default_factory=Lock)
    cached: Reply | None = None

    def expire(self) -> None:
        """空闲期也主动释放过期图像，不阻塞其他路或等待慢设备。"""
        if self.lock.acquire(blocking=False):
            try:
                if self.cached and time.monotonic_ns() - self.cached.received_ns > MAX_AGE_NS:
                    self.cached = None
            finally:
                self.lock.release()


def _unique(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """拒绝本机请求中的重名字段，避免不同解析器解释出不同的授权范围。"""
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("协议字段重复")
    return result


class Bridge:
    """独立授权的本地查看范围。Web 账号不持有 P0 原始帧接口或统计库权限。"""

    def __init__(self, config: Path, runtime: Path, db: Path, channels: list[str], *, install: bool = False) -> None:
        """只在有效期内启动，通道必须在命令行和私有计划中同时明确授权。"""
        private_dir(config.parent)
        private_dir(runtime)
        self.observations = runtime
        self.config, self.runtime, self.db = config, runtime, db
        base = load_plan(config)
        self.guard = PlanGuard(config, runtime, base, install=install)
        self.plan = base
        if (not self.authorized() or not channels or len(set(channels)) != len(channels)
                or (install and len(channels) != 1)
                or not set(channels).issubset(self.plan.channels)):
            raise PermissionError("监控通道未获准或计划不在有效期")
        self.install = channels[0] if install else None
        self.offline_heat = False
        self.timelines = Timelines()
        self.views = {key: _Preview() for key in channels}

    def authorized(self) -> bool:
        """读取前、处理后与交付前共同核验时段、准入文件和墙钟连续性。"""
        return self.guard.active()

    def recovering(self) -> bool:
        """仅长期普通预览容许校时后复核，取景和离线对账任务需要重新启动。"""
        return self.install is None and not self.offline_heat and self.guard.recovering()

    def resume(self) -> bool:
        """旧连接全部关闭后重新核实同一份授权，不保留校时前的任何画面。"""
        if self.recovering() and self.guard.resume():
            self.views = {key: _Preview() for key in self.views}
            return True
        return False

    def _list(self) -> Reply:
        """只投影允许展示的设备字段。链路不可用时保留设备原位，未知来源不标为在线。"""
        try:
            header, _ = request(self.runtime)
            rows = header.get("channels") if header.get("ok") is True else None
        except OSError:
            rows = None
        return self.directory(rows if isinstance(rows, dict) else {})

    def directory(self, rows: dict[str, object]) -> Reply:
        """短请求与状态推送共用同一套投影，禁止向浏览器暴露未授权机位。

        :param rows: P0 最新机位快照，断开时为空。
        :returns: 通过来源、画幅、时效与操作策略核验的目录。
        """
        public = []
        for index, key in enumerate(self.views, 1):
            channel = self.plan.channels[key]
            row = rows.get(key)
            media = row.get("media") if isinstance(row, dict) else None
            age = row.get("last_frame_ms") if isinstance(row, dict) else None
            online = (isinstance(row, dict) and row.get("state") == "online"
                      and row.get("source_id") == channel.source and row.get("configured_fps") == channel.fps
                      and type(age) is int and 0 <= age <= MAX_AGE_NS // 1_000_000
                      and isinstance(media, dict)
                      and (media.get("source_width"), media.get("source_height")) == channel.size)
            info = {}
            heat = self.install is None and channel.heatmap
            if self.install is None and self.plan.mode == "continuous":
                info = public_state(self.config.parent, key, row if isinstance(row, dict) else {})
                device = info.get("device")
                if isinstance(device, dict):
                    online = online and device.get("state") != "disabled"
                    heat = heat and device.get("analysis") is True
            public.append({"id": key, "label": channel.label or f"摄像头 {index:02d}", "version": channel.version,
                           "heatmap": heat, "online": online, **info})
        return Reply({"ok": True, "channels": public})

    def _latest(self, channel: Channel, cursor: str = "") -> Sample | None:
        """只向已绑定的通道请求画面。无新帧返回空值，失联或不符合授权的帧拒绝交付。"""
        header, pixels = request(self.runtime, channel.key, cursor)
        if header.get("ok") is not True:
            if cursor and header.get("reason") == "unchanged":
                return None
            raise OSError("无可用预览帧")
        now = time.monotonic_ns()
        frame = subscribed(channel, header, pixels, now)
        if (not _CURSOR.fullmatch(frame.cursor) or now - frame.received > MAX_AGE_NS
                or not self.plan.active(frame.utc) or abs(time.time() - frame.utc) > 1.1):
            raise ValueError("预览帧已失效")
        return frame

    def _frame(self, channel: Channel, after: str) -> Reply:
        """即使缓存命中也先向 P0 确认该路仍然有效；浏览器游标不能直接控制上游查询。"""
        view = self.views[channel.key]
        with view.lock:
            previous, view.cached = view.cached, None
            cursor = str(previous.meta["cursor"]) if previous else ""
            fresh = self._latest(channel, cursor)
            result = _encode(channel, fresh) if fresh else previous
            if not result or time.monotonic_ns() - result.received_ns > MAX_AGE_NS:
                return failure("unavailable")
            if not self.authorized():
                return failure("denied")
            view.cached = result
            return failure("unchanged") if after == result.meta["cursor"] else result

    def _analysis(self, channel: Channel, data: dict[str, str]) -> Reply:
        """复用单次分析结果，原画幅仅交付已发送的样本时间。

        :param channel: 已核对预览范围及规则版本的单路机位。
        :param data: 工作台传入的增量游标或当前媒体订阅指向。
        :returns: 同帧遮挡 JPEG 或对应播放时钟的匿名框，无结果时返回等待状态。
        """
        key = channel.key
        native = data["op"] == "tracks"
        target = (data.get("control", ""), data.get("stream", ""), data.get("proof", ""), key)
        clock = self.timelines.get(target) if native else None
        if native and not clock:
            return failure("unchanged")
        if self.plan.mode == "continuous" and not read_state(self.config.parent, key).analysis:
            return failure("unavailable") if native else self._frame(channel, data["after"])
        latest = self._latest(channel)
        if latest is None:
            return failure("unavailable")
        try:
            result = read_analysis(self.observations, self.plan, key, latest.epoch, image=not native)
        except (FileNotFoundError, ConnectionError, TimeoutError, BlockingIOError):
            # 分析服务重启不影响已获授权的普通遮挡画面。
            result = None
        if result is None:
            # 首次订阅或重建代次时仍显示当前遮挡画面。没有框字段表示等待，绝不伪造空场。
            if not native and latest.cursor != data["after"]:
                return _encode(channel, latest)
            return failure("unchanged")
        frame = result.frame
        if (frame.channel != key or frame.epoch != latest.epoch or not self.plan.active(frame.utc)
                or abs(time.time() - frame.utc) > 1.1 or len(result.boxes) > 200):
            return failure("unavailable")
        if self.plan.mode == "continuous" and not read_state(self.config.parent, key).analysis:
            return failure("unavailable")
        boxes = [[round(value, 4) for value in box] for box in result.boxes]
        fields: dict[str, object] = {"boxes": boxes}
        if result.tracking is not None:
            fields.update(analysisVersion=2, tracking=result.tracking)
        if clock is not None:
            stamp = clock.find(frame.epoch, frame.pts)
            if stamp is None or self.timelines.get(target) is not clock:
                return failure("unchanged")
            return Reply({"ok": True, "mode": clock.mode, "stamp": stamp,
                          "windowMs": presentation_window(channel.fps), **fields}, b"", frame.received)
        epoch, _, seq = data["after"].partition(".")
        if frame.epoch == epoch and frame.seq <= int(seq):
            return failure("unchanged")
        image = _encode(channel, frame)
        return Reply(dict(image.meta, **fields), image.jpeg, frame.received)

    def _query(self, data: object) -> Reply:
        """按操作严格限制请求字段，不解释来自 Web 侧的路径、地址或额外命令。"""
        if not isinstance(data, dict):
            return failure("invalid")
        if data.get("shop") != self.plan.shop or data.get("gateway") != self.plan.gateway:
            return failure("denied")
        keys = {"shop", "gateway", "op"}
        op = data.get("op")
        if self.install is not None:
            if op == "list" and data.keys() in (keys, keys | {"proof"}):
                return failure("maintenance")
            if op not in ("install-list", "install-frame"):
                return failure("denied")
            op = "list" if op == "install-list" else "frame"
        elif op in ("install-list", "install-frame"):
            return failure("denied")
        if op == "list" and data.keys() == keys:
            return self._list()
        keys.update(("channel", "version"))
        key = data.get("channel")
        if not isinstance(key, str) or key not in self.views:
            return failure("denied")
        channel = self.plan.channels[key]
        if data.get("version") != channel.version:
            return failure("changed")
        if op == "overlay" and data.keys() == keys:
            shape: dict[str, object] = {"version": channel.version,
                                        "zones": [{"key": z.key, "polygon": z.polygon} for z in channel.zones]}
            if door := channel.door:
                shape["door"] = {"line": door.line, "inside": door.inside, "outside": door.outside}
            return Reply({"ok": True, "overlay": shape})
        if op == "tracks" and data.keys() == keys | {"control", "stream", "proof"}:
            if not all(isinstance(value, str) and 0 < len(value) <= 128 for value in data.values()):
                return failure("invalid")
            return self._analysis(channel, data)
        if op in ("frame", "analysis") and data.keys() == keys | {"after"}:
            after = data["after"]
            if not isinstance(after, str) or (after and not _CURSOR.fullmatch(after)):
                return failure("invalid")
            if self.plan.mode == "continuous" and not read_state(self.config.parent, key).enabled:
                return failure("unavailable")
            return self._analysis(channel, data) if op == "analysis" else self._frame(channel, after)
        if op == "heat" and data.keys() == keys | {"metric", "period"}:
            metric, period = data["metric"], data["period"]
            if metric not in ("dwell", "passages") or period not in ("5m", "15m", "1h", "today"):
                return failure("invalid")
            if not channel.heatmap:
                return failure("denied")
            # 老版预览的历史请求不应触发整个控制会话的权限撤销。
            if period != "5m" and not self.offline_heat:
                return failure("unavailable")
            if self.plan.mode == "continuous" and not read_state(self.config.parent, key).analysis:
                return failure("unavailable")
            latest = self._latest(channel)
            if latest is None:
                return failure("unavailable")
            if period == "5m":
                live = read_live_heat(self.runtime, self.plan, key, latest.epoch, metric, period)
                if self.plan.mode == "continuous" and not read_state(self.config.parent, key).analysis:
                    return failure("unavailable")
                return Reply({"ok": True, "heat": dict(live, exclude=channel.exclude)})
            if self.db.exists():
                private_dir(self.db.parent)
            heat = read_heat(self.db, self.plan, key, metric, period, int(time.time()))
            return Reply({"ok": True, "heat": dict(heat, exclude=channel.exclude)})
        return failure("invalid")

    async def preview(self, line: bytes) -> Reply:
        """兼容无媒体连接的 HTTP 客户端，按画面或分析的实际生产者等待新结果。

        :param line: 本机已限长的单次请求。
        :returns: 即时响应、事件唤醒后再次核准的最新帧或有界等待超时。
        """
        reply = await asyncio.to_thread(self.respond, line)
        if reply.meta.get("reason") != "unchanged":
            return reply
        # 只有已通过 respond 全部范围和字段校验的画面请求能进入等待分支。
        data = json.loads(line, object_pairs_hook=_unique)
        if data["op"] not in ("frame", "analysis", "install-frame"):
            return reply
        channel = self.plan.channels[data["channel"]]
        try:
            async with asyncio.timeout(1.2):
                analyzing = (data["op"] == "analysis" and (self.plan.mode != "continuous"
                             or read_state(self.config.parent, channel.key).analysis))
                if analyzing:
                    epoch = data["after"].partition(".")[0]
                    try:
                        async with aclosing(stream_analysis(self.observations, self.plan, channel.key,
                                                            epoch, image=True)) as updates:
                            async for _ in updates:
                                # 订阅初值可能仍是旧帧或等待。每次真实通知后重新核准，
                                # 不将 P0 到帧误当成 P1 已完成，也不重置整体等待期限。
                                reply = await asyncio.to_thread(self.respond, line)
                                if reply.meta.get("reason") != "unchanged":
                                    return reply
                    except (FileNotFoundError, ConnectionError, BlockingIOError):
                        # 分析停用或重启后仍可等待普通遮挡帧；权限失败不得走此降级。
                        pass
                async with aclosing(sample_frames(self.runtime, channel.key, channel.source,
                                                  channel.size, data["after"])) as frames:
                    await anext(frames)
                return await asyncio.to_thread(self.respond, line)
        except TimeoutError:
            if data["op"] == "analysis":
                return await asyncio.to_thread(self.respond, line)
            # 普通源没有新帧仍是等待，浏览器独立执行帧龄截止；超时不能吞掉撤权。
            return reply if self.authorized() else failure("denied")
        except PermissionError:
            return failure("denied")
        except (OSError, StopAsyncIteration):
            return failure("unavailable")

    def respond(self, line: bytes) -> Reply:
        """每请求仅执行一个受限操作，边缘故障不透传异常细节。"""
        if not self.authorized():
            return failure("denied")
        try:
            doc = json.loads(line, object_pairs_hook=_unique)
        except (ValueError, RecursionError):
            return failure("invalid")
        try:
            result = self._query(doc)
            return result if self.authorized() else failure("denied")
        except PermissionError:
            return failure("denied")
        except (ValueError, TypeError, OverflowError, OSError, sqlite3.Error, cv2.error):
            return failure("unavailable")
