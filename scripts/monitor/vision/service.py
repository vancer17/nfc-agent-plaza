"""常驻视觉服务。按门店已保存规则接入本机媒体，独立于网页会话，不写入预览链路。"""

import argparse
import hmac
import json
import logging
import os
import re
import signal
import socket
import sqlite3
import struct
import threading
import time
from collections import deque
from collections.abc import Iterator
from contextlib import closing, suppress
from dataclasses import dataclass, field
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

from av.error import FFmpegError

from ..ports import MonitorPorts, port
from .capture import CLOCK, Picture, Sampler, credentials, pictures
from .detector import Detector, ensure_model
from .engine import Engine
from .tracking import Tracker

_LOG = logging.getLogger("monitor")
_ID = re.compile(r"[A-Za-z0-9_-]{1,64}")
MAX_AGE = 0.75  # 覆盖模型处理时间，超时直接放弃该业务样本。
type CameraKey = tuple[str, str]


@dataclass(frozen=True)
class Plan:
    """内部访问材料仅用于打开本机网关，不记录原始摄像机地址。"""

    shop: str
    rule: dict
    path: str
    basic: str = field(repr=False)


def _catalog(entries: list[dict]) -> dict[CameraKey, dict]:
    """以边缘清单为准。门店内来源和统计机位分别唯一，临时离线不改变登记状态。"""
    sources: dict[CameraKey, dict] = {}
    ids: dict[str, set[str]] = {}
    for source in entries:
        shop, alias = source["shopId"], source["id"]
        camera = source.get("cameraId", alias)
        known = ids.setdefault(shop, set())
        if (
            not re.fullmatch("[A-Za-z0-9_-]{1,90}", shop)
            or not _ID.fullmatch(alias)
            or not _ID.fullmatch(camera)
            or type(source.get("enabled", True)) is not bool
            or len(known) >= 64
            or camera in known
            or (shop, alias) in sources
        ):
            raise ValueError("视频源清单无效")
        known.add(camera)
        sources[shop, alias] = source
    return sources


def _shop_plans(
    shop: str,
    payload: str,
    bindings: str,
    key: str,
    sources: dict[CameraKey, dict],
) -> Iterator[tuple[CameraKey, Plan]]:
    """工作台写入已校验；缺字段或损坏的行只让受影响的订阅失效。"""
    if not re.fullmatch("[A-Za-z0-9_-]{1,90}", shop):
        return
    bound = json.loads(bindings)
    for rule in json.loads(payload)["cameras"]:
        if not isinstance(rule, dict) or rule.get("enabled") is not True:
            continue
        camera, source, quality = (
            rule.get(k) for k in ("cameraId", "sourceId", "quality")
        )
        if (
            not isinstance(source, str)
            or not _ID.fullmatch(source)
            or not isinstance(camera, str)
            or not _ID.fullmatch(camera)
            or quality not in ("main", "sub")
            or rule.get("fps") not in (3, 5, 10)
            or type(rule.get("revision")) is not int
            or rule["revision"] < 1
        ):
            continue
        entry = sources.get((shop, source))
        if (
            not entry
            or not entry.get("enabled", True)
            or entry.get("cameraId", source) != camera
        ):
            continue
        address = entry.get(quality)
        if (
            not address
            or bound.get(camera)
            != hmac.digest(key.encode(), address.encode(), "sha256").hex()
        ):
            continue
        path = f"{shop}/{source}/{quality}"
        yield (shop, camera), Plan(shop, rule, path, credentials(key, path, address))


def load(
    root: Path, config_path: Path | None = None
) -> tuple[str, dict[CameraKey, Plan]]:
    """读取边缘清单与已保存的分析规则；运行配置可由 Compose 独立挂载。"""
    with (config_path or root / "monitor/config.json").open("rb") as fp:
        stat = os.fstat(fp.fileno())
        if stat.st_size > 1024 * 1024 or os.name != "nt" and stat.st_mode & 0o077:
            raise PermissionError("私有监控配置无效")
        private = json.load(fp)
    key = private["accessKey"]
    if not re.fullmatch("[0-9a-f]{48}", key):
        raise ValueError("监控设备密钥无效")
    token = hmac.digest(key.encode(), b"monitor/analytics/snapshot", "sha256").hex()
    sources = _catalog(private["sources"])
    database = root / "shops.sqlite"
    plans = {}
    if not database.is_file():
        return token, plans
    with closing(
        sqlite3.connect(database.resolve().as_uri() + "?mode=ro", uri=True, timeout=0.2)
    ) as db:
        if not db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='monitor_analytics'"
        ).fetchone():
            return token, plans
        rows = db.execute("""SELECT s.id,a.payload,a.bindings FROM shops s
            JOIN monitor_analytics a ON a.shop=s.id AND a.owner=s.owner""")
        for row in rows:
            try:
                plans.update(_shop_plans(*row, key, sources))
            except (ValueError, TypeError, KeyError, AttributeError):
                _LOG.warning("已跳过损坏的门店分析配置")
    return token, plans


@dataclass(frozen=True)
class Sample:
    """每个待处理样本携带来源代次，避免断流前正在推理的旧帧进入新段。"""

    picture: Picture
    epoch: str
    at: float
    reduced: bool = False


class Reader:
    """每路独立地读取和解码，只为推理线程保留最后一帧。"""

    def __init__(self, plan: Plan, wake: threading.Event, rtsp_port: int) -> None:
        """接收已验证的网关端口，为当前机位创建单个读取线程。"""
        self.plan = plan
        self.wake = wake
        self.rtsp_port = rtsp_port
        self.pending: deque[Sample] = deque(maxlen=1)
        self.stopped = threading.Event()
        self.sock: socket.socket | None = None
        self.epoch = ""
        self.online = False
        self.reduced = False
        self.overwritten = 0
        self.thread = threading.Thread(
            target=self.read, name="rtsp-reader", daemon=True
        )
        self.thread.start()

    def stop(self) -> None:
        """立即解除阻塞读取；仅关闭分析订阅，网关的其他读者不受影响。"""
        self.stopped.set()
        conn = self.sock
        if conn:
            with suppress(OSError):
                conn.shutdown(socket.SHUT_RDWR)
        self.pending.clear()

    def read(self) -> None:
        """延迟重试仅发生在当前通道；新连接从下一幅可解码画面建立时基。"""
        delay = 1
        while not self.stopped.is_set():
            try:
                self.epoch = uuid4().hex
                with socket.create_connection(("127.0.0.1", self.rtsp_port), timeout=12) as sock:
                    self.sock = sock
                    if self.stopped.is_set():
                        return
                    sampler = Sampler(self.plan.rule["fps"])
                    first = None
                    for frame in pictures(sock, self.plan.path, self.plan.basic):
                        if self.stopped.is_set():
                            return
                        if first is None:
                            first = frame.ticks
                            anchor = time.time()
                            size = (frame.frame.width, frame.frame.height)
                        elapsed = frame.ticks - first
                        if (
                            size != (frame.frame.width, frame.frame.height)
                            or abs(time.time() - anchor - elapsed / CLOCK) > 2
                        ):
                            raise ValueError("画幅或时钟变化")
                        target = 2 if self.reduced else self.plan.rule["fps"]
                        if target != sampler.fps:
                            sampler = Sampler(target)
                        if not sampler.take(elapsed):
                            continue
                        self.online = True
                        delay = 1
                        if self.pending:
                            self.overwritten += 1
                        self.pending.append(
                            Sample(
                                frame, self.epoch, anchor + elapsed / CLOCK, target == 2
                            )
                        )
                        self.wake.set()
            except (
                OSError,
                ValueError,
                EOFError,
                KeyError,
                IndexError,
                RuntimeError,
                FFmpegError,
                struct.error,
            ) as exc:
                if not self.stopped.is_set():
                    _LOG.warning(
                        "分析取流中断 camera=%s reason=%s",
                        self.plan.rule["cameraId"],
                        type(exc).__name__,
                    )
            finally:
                self.online = False
                self.pending.clear()
                self.sock = None
                self.wake.set()
            self.stopped.wait(delay)
            delay = min(30, delay * 2)


class Channel:
    """主调度线程独占跟踪器，HTTP 线程只读取一次性替换的观测快照。"""

    def __init__(self, plan: Plan, wake: threading.Event, db: Path, rtsp_port: int) -> None:
        """用当前服务的网关端口取流，统计仍写入原机位的客流库。"""
        self.reader = Reader(plan, wake, rtsp_port)
        self.db = db
        self.last_run = 0.0
        self.engine: Engine | None = None
        self.epoch = ""
        self.seq = 0
        self.last: tuple[float, dict] | None = None
        self.late = 0
        self.last_late_epoch = ""
        self.processed = 0

    def reset(self) -> None:
        """关停旧跟踪段，释放未完成访问及旧框。"""
        self.last = None
        if self.engine:
            engine, self.engine = self.engine, None
            engine.close()

    def stop(self) -> None:
        self.reader.stop()
        self.reset()

    def snapshot(self) -> dict:
        """新鲜度基于收包的单调时钟；过期和不可用都不冒充有效空场。"""
        rule = self.reader.plan.rule
        last = self.last
        age = max(0, int((time.monotonic() - last[0]) * 1000)) if last else 0
        base = {
            key: rule[key] for key in ("cameraId", "sourceId", "quality", "revision")
        }
        current = self.reader.online and self.epoch == self.reader.epoch
        if last and current and age < MAX_AGE * 1000:
            return {**base, **last[1], "ageMs": age}
        status = (
            "offline"
            if not self.reader.online
            else "stale"
            if last or self.last_late_epoch == self.reader.epoch
            else "starting"
        )
        return {
            **base,
            "streamEpoch": self.reader.epoch or "pending",
            "seq": self.seq if current else 0,
            "rtpTimestamp": 0,
            "ageMs": age,
            "status": status,
            "boxes": [],
        }

    def consume(self, detector: Detector) -> None:
        """推理前后都复核帧龄；临时框在内存发布，不依赖浏览器或视频输出。"""
        try:
            sample = self.reader.pending.popleft()
        except IndexError:
            return
        self.last_run = time.monotonic()
        frame = sample.picture
        if self.last_run - frame.received >= MAX_AGE:
            self.late += 1
            self.last_late_epoch = sample.epoch
            return
        if self.epoch != sample.epoch or self.engine is None:
            self.reset()
            self.epoch, self.seq = sample.epoch, 0
            self.engine = Engine(self.reader.plan.rule, self.db, self.reader.plan.shop)
        boxes = detector.detect(frame.frame)
        if (
            time.monotonic() - frame.received >= MAX_AGE
            or not self.reader.online
            or self.reader.epoch != sample.epoch
        ):
            self.late += 1
            self.last_late_epoch = sample.epoch
            return
        result = self.engine.observe(sample.at, boxes, reduced=sample.reduced)
        self.seq += 1
        self.processed += 1
        self.last = (
            frame.received,
            {
                **result,
                "reduced": sample.reduced,
                "streamEpoch": self.epoch,
                "seq": self.seq,
                "rtpTimestamp": frame.ticks % 2**32,
                "status": "ok",
            },
        )


class Runtime:
    """共享单个推理请求。定期重读授权，按源覆盖旧帧，轮转时给入口少量优先权。"""

    def __init__(self, root: Path, config_path: Path | None = None, rtsp_port: int = MonitorPorts().rtsp) -> None:
        """每次启动固定网关端口，工作台重载只增删机位订阅。"""
        self.root = root
        self.config_path = config_path
        self.rtsp_port = rtsp_port
        self.wake = threading.Event()
        self.active: tuple[str, dict[CameraKey, Channel]] = ("", {})
        self.failed = False
        self.reduced = False

    def apply(self, token: str, plans: dict[CameraKey, Plan]) -> None:
        """停掉被禁用或重标定的订阅。无关机位保留原有读者与跟踪状态。"""
        _, old = self.active
        live = {k: c for k, c in old.items() if plans.get(k) == c.reader.plan}
        self.active = token, live
        for key, channel in old.items():
            if key not in live:
                with suppress(sqlite3.Error):
                    channel.stop()
        added = {
            k: Channel(p, self.wake, self.root / "monitor/traffic.sqlite", self.rtsp_port)
            for k, p in plans.items()
            if k not in live
        }
        self.active = token, {**live, **added}

    def reload(self) -> None:
        """配置失效时停止接入并清除旧观测。"""
        try:
            token, plans = load(self.root, self.config_path)
            self.failed = False
        except (
            OSError,
            ValueError,
            KeyError,
            AttributeError,
            TypeError,
            sqlite3.Error,
        ) as exc:
            if not self.failed:
                _LOG.warning("读取分析配置失败，已暂停 reason=%s", type(exc).__name__)
            token, plans = "", {}
            self.failed = True
        self.apply(token, plans)

    def run(self, detector: Detector, stopped: threading.Event) -> None:
        """按最近一次服务时间公平轮转。超载连续出现才降频，持续恢复后解除。"""
        refresh = report = 0.0
        previous = {}
        busy = healthy = 0
        while not stopped.is_set():
            now = time.monotonic()
            if now >= refresh:
                self.reload()
                refresh = now + 1
            channels = self.active[1].values()
            if now >= report:
                totals = {
                    c: (c.processed, c.reader.overwritten, c.late) for c in channels
                }
                done, dropped, late = (
                    sum(v[i] - previous.get(c, (0, 0, 0))[i] for c, v in totals.items())
                    for i in range(3)
                )
                if totals:
                    _LOG.info(
                        "分析路数=%d 处理=%d 覆盖=%d 过龄=%d 区域限频=%s",
                        len(totals),
                        done,
                        dropped,
                        late,
                        self.reduced,
                    )
                overloaded = dropped + late > max(1, done * 0.15)
                busy = busy + 1 if overloaded else 0
                healthy = 0 if overloaded else healthy + 1
                if busy >= 2:
                    self.reduced = True
                if healthy >= 3:
                    self.reduced = False
                previous = totals
                report = now + 5
            ready = []
            for c in channels:
                if not c.reader.online and c.engine:
                    with suppress(sqlite3.Error):
                        c.reset()
                door = bool(c.reader.plan.rule.get("door"))
                c.reader.reduced = self.reduced and not door
                if c.reader.pending:
                    ready.append((c.last_run - (0.08 if door else 0.0), c))
            if not ready:
                self.wake.wait(0.1)
                self.wake.clear()
                continue
            _, selected = min(ready, key=lambda item: item[0])
            try:
                selected.consume(detector)
            except Exception as exc:  # noqa: BLE001  单路插件的非标准异常也须隔离，避免泄露源地址。
                _LOG.warning(
                    "单路分析中断 camera=%s reason=%s",
                    selected.reader.plan.rule["cameraId"],
                    type(exc).__name__,
                )
                with suppress(sqlite3.Error):
                    selected.reset()
                selected.reader.stop()
                # 下次刷新时重建此通道，保留其他读者。
                token, active = self.active
                self.active = (
                    token,
                    {k: c for k, c in active.items() if c is not selected},
                )


class SnapshotServer(ThreadingHTTPServer):
    """唯一的结果端口兼作单实例锁，避免同一主机的两个进程重复记账。"""

    allow_reuse_port = False
    allow_reuse_address = os.name != "nt"

    def server_bind(self) -> None:
        """Windows 显式独占；其他系统保留进程退出后快速重启的能力。"""
        if os.name == "nt":
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        super().server_bind()


def handler(runtime: Runtime) -> type[BaseHTTPRequestHandler]:
    """仅向受信任的同机后端返回当前快照。不提供源地址、历史轨迹或控制接口。"""

    class Handler(BaseHTTPRequestHandler):
        """不记录请求路径、查询参数及认证信息。"""

        timeout = 2

        def log_message(self, *args) -> None:
            """关闭默认访问日志。"""

        def do_GET(self) -> None:
            """轮询只读取每路最近一次发布的数据，不等待推理。"""
            token, active = runtime.active
            supplied = self.headers.get("Authorization", "").encode()
            if not token or not hmac.compare_digest(
                supplied, ("Bearer " + token).encode()
            ):
                self.send_error(403)
                return
            try:
                url = urlsplit(self.path)
                query = parse_qs(url.query, strict_parsing=True, max_num_fields=2)
                shop = query["shopId"][0]
                ids = query["cameraIds"][0].split(",")
                if (
                    url.path != "/snapshot"
                    or not re.fullmatch("[A-Za-z0-9_-]{1,90}", shop)
                    or len(ids) > 9
                    or len(set(ids)) != len(ids)
                    or not all(_ID.fullmatch(c) for c in ids)
                ):
                    raise ValueError
            except (KeyError, ValueError):
                self.send_error(400)
                return
            items = [active[shop, c].snapshot() for c in ids if (shop, c) in active]
            body = json.dumps(
                {"items": items}, separators=(",", ":"), allow_nan=False
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Cache-Control", "no-store")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            with suppress(OSError):
                self.wfile.write(body)

    return Handler


def lower_priority() -> None:
    """分析优先级低于媒体与工作台，操作系统不允许调整时仍保留推理线程上限。"""
    if os.name == "nt":
        import ctypes

        kernel = ctypes.windll.kernel32
        kernel.SetPriorityClass(
            kernel.GetCurrentProcess(), 0x4000
        )  # BELOW_NORMAL_PRIORITY_CLASS
    else:
        with suppress(OSError):
            os.nice(5)


def main() -> None:
    """入口只依赖本机配置与模型。启动占用唯一端口，避免多份进程重复入账。"""
    root = Path(os.getenv("SHOP_DATA_DIR") or ".shop-data").resolve()
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--settings", type=Path)
    parser.add_argument("--models", type=Path, default=root / "monitor/models")
    parser.add_argument("--model", choices=("nano", "tiny"), default="tiny")
    parser.add_argument("--threads", type=int, choices=range(1, 9), default=2)
    parser.add_argument(
        "--download", action="store_true", help="仅在明确授权时下载并校验模型"
    )
    parser.add_argument("--prepare", action="store_true", help="校验并试载模型后退出")
    args = parser.parse_args()
    settings = json.loads(args.settings.read_bytes()) if args.settings else {}
    if not isinstance(settings, dict):
        raise ValueError("视觉配置必须是对象")
    defaults = MonitorPorts()
    snapshot_port = port(settings.get("snapshotPort", defaults.snapshot), "snapshotPort")
    rtsp_port = port(settings.get("rtspPort", defaults.rtsp), "rtspPort")
    lower_priority()
    os.umask(0o077)
    path = ensure_model(args.model, args.models, args.download)
    detector = Detector(path, args.threads)
    # 提前完成跟踪依赖导入和初始分配，避免首次接入时丢失数秒画面。
    Tracker(5).update(time.time(), [])
    if args.prepare:
        _LOG.info("模型校验与载入成功")
        return
    runtime = Runtime(root, args.config, rtsp_port)
    stopped = threading.Event()
    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, lambda *_: stopped.set())
    with SnapshotServer(("127.0.0.1", snapshot_port), handler(runtime)) as server:
        http = threading.Thread(target=server.serve_forever, daemon=True)
        http.start()
        _LOG.info("本机分析服务已启动，等待启用的机位")
        try:
            runtime.run(detector, stopped)
        finally:
            runtime.apply("", {})
            server.shutdown()
            http.join()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(message)s")
    try:
        main()
    except (OSError, ValueError, ImportError, RuntimeError, sqlite3.Error) as error:
        _LOG.error(
            "分析服务启动或运行失败，请检查模型、私有配置与本机快照端口 reason=%s",
            type(error).__name__,
        )
        raise SystemExit(1) from None
