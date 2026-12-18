"""P1 实时热度。按来源代次保留一小时内存环，在线仅发布最近五分钟的实时快照。"""

import fcntl
import json
import os
import socket
import stat
import struct
import time
from array import array
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from copy import copy, deepcopy
from pathlib import Path
from threading import Event, Lock, Thread
from typing import Literal, cast

from camera_edge.config import private_dir
from camera_edge.operations import _revision

from .config import Channel, Plan
from .heat import HeatReport, blocked_cells, heat_report
from .types import HEAT_HEIGHT as HEIGHT
from .types import HEAT_WIDTH as WIDTH
from .types import HeatDelta

type Metric = Literal["dwell", "passages"]  # 可发布的人秒与经确认的经过次数。
type Period = Literal["5m"]  # 保持实时预览协议兼容，不能通过订阅查看历史片。
_STEP = 5  # 每片包含五个已结束的 UTC 秒，缺口不补点。
_SPAN = 300  # 在线只有一个五分钟滚动窗口。
_CAPACITY = 3600 // _STEP  # 环中最多保留 720 片。
_SOCKET = "traffic-heat.sock"  # 只有同一账号运行的监控桥可以订阅快照。


class _Counts:
    """一份稠密汇总。每格只保存双精度人秒和无符号 32 位次数。"""

    __slots__ = ("dwell", "passages", "valid")

    def __init__(self) -> None:
        """空场也保留有效观测时长。"""
        self.valid = 0.
        self.dwell = array("d", [0.]) * (WIDTH * HEIGHT)
        self.passages = array("I", [0]) * (WIDTH * HEIGHT)

    def merge(self, other: "_Counts", sign: int) -> None:
        """五秒一次，加新片、减离窗片；不在查询时遍历整小时数据。"""
        self.valid += sign * other.valid
        for k, seconds in enumerate(other.dwell):
            if seconds:
                self.dwell[k] += sign * seconds
        for k, entries in enumerate(other.passages):
            if entries:
                self.passages[k] += sign * entries


def _boundary(second: int) -> int:
    """对齐到最近已结束的五秒片右端点。"""
    return second - second % _STEP


class _Ring:
    """同一来源代次的时间环。未完成片独立于可读的滚动累计，跨日连续滚动。"""

    def __init__(self, start: int, epoch: str = "") -> None:
        """授权生效、进程重启或换源后从真实起点重新积累。"""
        self.start, self.epoch = start, epoch
        self.last = start - 1
        self.end = _boundary(start)
        self.pending: _Counts | None = None
        self.ring: deque[_Counts | None] = deque(maxlen=_CAPACITY)
        self.total = _Counts()

    def advance(self, end: int) -> None:
        """按时间淘汰而非按有效片数。长时间离线先结算尾片，再一次性丢弃过期环。"""
        while self.end < end:
            if self.pending is None and end - self.end >= _CAPACITY * _STEP:
                self.ring.clear()
                self.total = _Counts()
                self.end = end
                break
            length = _SPAN // _STEP
            leaving = self.ring[-length] if len(self.ring) >= length else None
            if leaving is not None:
                self.total.merge(leaving, -1)
            if self.pending is not None:
                self.total.merge(self.pending, 1)
            self.ring.append(self.pending)
            self.pending = None
            self.end += _STEP

    def commit(self, second: int, valid: float, delta: HeatDelta) -> None:
        """将已验收的稀疏增量合入当前片，秒结束恰在边界时立即对外可读。"""
        self.advance(_boundary(second))
        if valid:
            if self.pending is None:
                self.pending = _Counts()
            self.pending.valid += valid
            for cell, amount in delta.dwell.items():
                self.pending.dwell[cell] += amount
            for cell, count in delta.passages.items():
                self.pending.passages[cell] += count
        self.last = second
        self.advance(_boundary(second + 1))

    def snapshot(self, now: int) -> "_Ring":
        """在锁内复制尚会修改的累计量。已封片只读共享，断流时的淘汰计算留到锁外。"""
        view = copy(self)
        view.total = deepcopy(self.total)
        if _boundary(now) > self.end:
            view.pending = deepcopy(self.pending)
            view.ring = self.ring.copy()
        return view

    def window(self, now: int) -> tuple[int, int, _Counts]:
        """在快照内读取完整片，给 P1 留出首秒结算时间。读者不能提前封闭写入者的时间片。"""
        target = _boundary(now)
        if target < self.end:
            return target, target, _Counts()
        if now - self.last > 2:
            self.advance(target)
        return min(self.end, max(self.end - _SPAN, self.start)), self.end, self.total


class LiveHeat:
    """一份授权计划的内存仓储。查询只取同一通道版本和当前 P0 代次，重启不回填历史。"""

    def __init__(self, plan: Plan, start: int, *, home: Path | None = None) -> None:
        """仅分配单独获准的通道。首次观测之前的等待时间也计入本轮覆盖分母。"""
        self.plan = plan
        self.start = max(start, plan.start)
        self.home = home if plan.mode == "continuous" else None
        self._revisions: dict[str, str] = {}
        self._lock = Lock()
        self._rings = {key: _Ring(self.start) for key, c in plan.channels.items() if c.heatmap}
        self._blocked: dict[str, set[int]] = {}

    def set_analysis(self, key: str, enabled: bool, now: int, revision: str) -> None:
        """暂停立即丢弃该路历史，恢复从当前时刻重新积累，禁止重放停用前的热度。"""
        if not self.plan.channels[key].heatmap:
            return
        with self._lock:
            if not enabled or self._revisions.get(key, revision) != revision:
                self._rings.pop(key, None)
            self._revisions[key] = revision
            if enabled and key not in self._rings:
                self._rings[key] = _Ring(max(now, self.start))

    def commit(self, channel: Channel, epoch: str, second: int, valid: float, delta: HeatDelta) -> None:
        """只在客流游标提交后调用。重放、启动前的补缺和旧修订均不能进入当次统计。"""
        if not channel.heatmap or self.plan.channels.get(channel.key) != channel:
            raise PermissionError("热度通道或版本未获授权")
        with self._lock:
            ring = self._rings.get(channel.key)
            if ring is None or second <= ring.last or not self.plan.active(second):
                return
            if epoch and epoch != ring.epoch:
                if ring.epoch:
                    ring = self._rings[channel.key] = _Ring(second, epoch)
                else:
                    ring.epoch = epoch
            if epoch:
                ring.commit(second, valid, delta)

    def read(self, channel: str, epoch: str, metric: Metric, period: Period, now: int) -> HeatReport:
        """交付经过最小样本和排除区筛选的当次热度，不交付原始格和历史参照。"""
        if (channel not in self.plan.channels or not self.plan.channels[channel].heatmap or not self.plan.active(now)
                or not isinstance(epoch, str) or not epoch.isalnum() or len(epoch) > 64):
            raise PermissionError("通道、代次或时段未获授权")
        if metric not in ("dwell", "passages") or period != "5m":
            raise ValueError("热度口径或时间范围无效")
        source = self.plan.channels[channel]
        passages = metric == "passages"
        with self._lock:
            ring = self._rings.get(channel)
            if ring is None:
                raise BlockingIOError("当前机位分析已暂停")
            if ring.epoch != epoch:
                return heat_report(source, _boundary(now), _boundary(now), passages, [])
            view = ring.snapshot(now)
        start, end, counts = view.window(now)
        if channel not in self._blocked:
            self._blocked[channel] = blocked_cells(source)
        # 减去最后一片时抑制浮点尾差，彻底缺测不能误报为样本不足。
        values = counts.passages if passages else counts.dwell
        cells = {index: value for index, value in enumerate(values) if value > 1e-8}
        valid = counts.valid if counts.valid > 1e-8 else 0.
        report = heat_report(source, start, end, passages, [(valid, cells)], blocked=self._blocked[channel])
        with self._lock:
            if self._rings.get(channel) is not ring:
                return heat_report(source, end, end, passages, [])
            # 两次策略轮询之间也可能发生一次完整暂停和恢复。旧环在复核前始终不可读。
            if self.home is not None and self._revisions.get(channel) != _revision(self.home, channel):
                raise BlockingIOError("等待机位分析状态复核")
        return report


def _peer(connection: socket.socket) -> None:
    """双向检查 Unix 对端账号，拒绝目录外的其他本机用户。"""
    _, uid, _ = struct.unpack("iII", connection.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
    if uid != os.getuid():
        raise PermissionError("本机热度接口仅限采集账号")


def _line(connection: socket.socket, limit: int) -> dict[str, object]:
    """每次短连接只消费一条有界 JSON 消息，分段发送不延长总期限。"""
    deadline = time.monotonic() + (connection.gettimeout() or .25)
    data = bytearray()
    while not data.endswith(b"\n"):
        remaining = deadline - time.monotonic()
        if remaining <= 0 or len(data) >= limit:
            raise OSError("热度消息过长或超时")
        connection.settimeout(remaining)
        part = connection.recv(limit - len(data))
        if not part:
            raise OSError("热度消息不完整")
        data.extend(part)
    result = json.loads(data)
    if not isinstance(result, dict):
        raise OSError("热度消息格式无效")
    return result


def _scope(plan: Plan, channel: str) -> dict[str, object]:
    """协议绑定整份授权有效期和当前通道的来源、规则、画幅及遮挡修订。"""
    source = plan.channels.get(channel)
    if not source or not source.heatmap:
        raise PermissionError("未启用通道热度")
    return {"shop": plan.shop, "gateway": plan.gateway, "start": plan.start, "end": plan.end,
            "channel": channel, "version": source.version}


def read_live_heat(runtime: Path, plan: Plan, channel: str, epoch: str,
                   metric: Metric, period: Period) -> HeatReport:
    """监控桥按最新合格帧的来源代次读取快照。服务不可达时不能降级到旧历史表。"""
    private_dir(runtime)
    request = dict(_scope(plan, channel), epoch=epoch, metric=metric, period=period)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as connection:
        connection.settimeout(.6)
        connection.connect(str(runtime / _SOCKET))
        _peer(connection)
        connection.sendall(json.dumps(request).encode() + b"\n")
        result = _line(connection, 32768)
    if result.get("denied") or not plan.active(time.time()):
        raise PermissionError("当前热度计划不可用")
    if result.get("paused"):
        raise BlockingIOError("当前机位分析已暂停")
    if (result.keys() != HeatReport.__required_keys__ or result["width"] != WIDTH or result["height"] != HEIGHT
            or result["reference"] is not None or not isinstance(result["values"], list)
            or len(result["values"]) != (WIDTH * HEIGHT if result["status"] == "ok" else 0)):
        raise ValueError("热度快照格式无效")
    return cast(HeatReport, result)


def _respond(live: LiveHeat, connection: socket.socket, allowed: Callable[[], bool]) -> None:
    """只允许读取当前版本的聚合矩阵，时间取自服务端，交付前再次检查授权。"""
    connection.settimeout(.25)
    _peer(connection)
    try:
        request = _line(connection, 1024)
        epoch, metric, period = (request.pop(key, None) for key in ("epoch", "metric", "period"))
        channel = request.get("channel")
        if (not allowed() or not isinstance(channel, str) or request != _scope(live.plan, channel)
                or not isinstance(epoch, str) or metric not in ("dwell", "passages")
                or period != "5m"):
            raise PermissionError("热度订阅未获授权")
        report = live.read(channel, epoch, metric, period, int(time.time()))
        reply = json.dumps(report, separators=(",", ":"), allow_nan=False).encode()
        if not allowed() or not live.plan.active(time.time()):
            raise PermissionError("热度授权已结束")
    except BlockingIOError:
        reply = b'{"paused":true}'
    except (PermissionError, ValueError, RecursionError):
        reply = b'{"denied":true}'
    connection.sendall(reply + b"\n")


@contextmanager
def serve_heat(runtime: Path, live: LiveHeat, allowed: Callable[[], bool]) -> Iterator[None]:
    """开设同账号只读快照服务。单独的有界监听线程负责 I/O，慢请求不占用推理线程。"""
    if not any(c.heatmap for c in live.plan.channels.values()):
        yield
        return
    private_dir(runtime)
    path = runtime / _SOCKET
    stopped = Event()

    def listen() -> None:
        """单线程串行短请求，超时或请求端离开即回收连接。"""
        while not stopped.is_set():
            try:
                connection, _ = server.accept()
                with connection:
                    _respond(live, connection, allowed)
            except OSError:
                continue

    with (socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server,
          (runtime / "traffic-heat.lock").open("ab") as lock):
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if path.is_socket() and stat.S_ISSOCK(path.lstat().st_mode):
            path.unlink()  # 持有独占锁后才清理上次异常退出遗留的套接字。
        server.bind(str(path))
        original = path.lstat()
        try:
            path.chmod(0o600)
            server.settimeout(.1)
            server.listen(8)
            worker = Thread(target=listen, name="traffic-heat")
            worker.start()
            try:
                yield
            finally:
                stopped.set()
                worker.join()
        finally:
            if path.is_socket() and os.path.samestat(path.lstat(), original):
                path.unlink()
