"""门店标定试算进程。通过私有 Unix 套接字按需提供同帧结果，不接收外部 URL，不落盘。"""
import base64
import fcntl
import json
import os
import signal
import socketserver
import sys
import threading
import time
import uuid
from pathlib import Path

import av
import cv2

from analytics import Analytics
from detector import Detector, Tracker

# 门店网关地址带只读认证，媒体库的原始诊断不得直接进入日志。
av.logging.set_level(av.logging.PANIC)
IDLE_SECONDS = 8
MAX_STREAMS = 4
MAX_TRIALS = 8


class Calculation:
    """同一路共享跟踪结果，每个试算和已发布版本分别维护人次与停留。"""

    def __init__(self, rule: dict):
        self.rule = rule
        self.seen = time.monotonic()
        self.reset()

    def reset(self) -> None:
        """时间轴不连续时保留规则和查看者，但丢弃断点前的试算状态。"""
        self.counts = Analytics(self.rule)
        self.stats = None
        self.applied_at = None

    def observe(self, frame: dict, timestamp: float) -> None:
        """只有参考画幅相符且真正处理过一帧后才确认生效。"""
        if any(frame[k] != self.rule[k] for k in ("width", "height")):
            return
        self.stats = self.counts.update(timestamp, frame["tracks"])
        if self.applied_at is None:
            self.applied_at = frame["at"]


class Camera:
    """一台机位只保留一个最新待推理帧。输入掉线后整路销毁，再请求时启动新的会话。"""

    def __init__(self, url: str, detector: Detector):
        self.url = url
        self.detector = detector
        self.condition = threading.Condition()
        self.last_view = time.monotonic()
        self.last_explicit = None
        self.alive = True
        self.pending = None
        self.frame = None
        self.version = 0
        self.active = None
        self.trials: dict[str, Calculation] = {}
        self.session = uuid.uuid4().hex
        threading.Thread(target=self._capture, daemon=True).start()
        threading.Thread(target=self._analyze, daemon=True).start()

    def stop(self) -> None:
        """唤醒等候方并清空持有的帧，禁止断流沿用旧结果。"""
        with self.condition:
            self.alive = False
            self.frame = self.pending = None
            self.condition.notify_all()

    def _capture(self) -> None:
        """以主码流 PTS 采样。处理忙时覆盖待处理帧，绝不累计迟到的帧。"""
        try:
            with av.open(self.url, options={"rtsp_transport": "tcp"}, timeout=(7, 4)) as source:
                source.streams.video[0].cctx.thread_count = 2
                origin = None
                previous = None
                due = 0
                for image in source.decode(video=0):
                    now = time.monotonic()
                    if not self.alive or now - self.last_view > IDLE_SECONDS:
                        return
                    # RTSP 首帧可能没有 PTS，随后的时间可从负数开始，不能混入主机时钟。
                    if image.time is None:
                        continue
                    if origin is None:
                        origin = image.time
                    pts = image.time - origin
                    with self.condition:
                        gate = (self.active and self.active.rule["line"]) or any(
                            t.rule["line"] for t in self.trials.values())
                        interval = .125 if gate else .25
                        # 固定时间网格，避免 20 FPS 的源每次向上取整后越采越慢。
                        if previous is None or pts < previous or pts - due > interval:
                            due = pts
                        if previous == pts or pts < due - .002:
                            continue
                        previous = pts
                        due += interval
                        self.pending = image, pts, int(time.time()*1000)
                        self.condition.notify_all()
        except Exception:
            print("机位取流中断，请检查本机网关和主码流。", file=sys.stderr)
        finally:
            self.stop()

    def _analyze(self) -> None:
        """每路独立推理请求和跟踪状态，同帧缩略图与坐标一次性发布。"""
        try:
            request = self.detector.compiled.create_infer_request()
            tracker = Tracker()
            previous = None
            sequence = 0
            while True:
                with self.condition:
                    self.condition.wait_for(lambda: not self.alive or self.pending is not None)
                    if not self.alive:
                        return
                    image, pts, at = self.pending
                    self.pending = None
                width, height = image.width, image.height
                if previous is not None and not 0 < pts - previous <= 1:
                    # 首次解码可快速吐出缓存的关键帧组。丢弃旧轨迹，保留本次取流连接。
                    tracker = Tracker()
                    sequence = 0
                    with self.condition:
                        self.session = uuid.uuid4().hex
                        self.frame = None
                        if self.active:
                            self.active.reset()
                        for trial in self.trials.values():
                            trial.reset()
                previous = pts
                sequence += 1
                pixels = image.to_ndarray(format="bgr24")
                detections = self.detector.detect(pixels, request)
                tracks = tracker.update(detections, pts, width, height)
                scale = min(1, 960 / max(width, height))
                small = cv2.resize(pixels, (round(width*scale), round(height*scale)))
                ok, jpeg = cv2.imencode(".jpg", small, [cv2.IMWRITE_JPEG_QUALITY, 80])
                if not ok:
                    continue
                frame = dict(width=width, height=height, at=at, sequence=sequence, session=self.session,
                             image=base64.b64encode(jpeg).decode("ascii"), tracks=tracks)
                with self.condition:
                    if not self.alive:
                        return
                    if self.frame and (self.frame["width"], self.frame["height"]) != (width, height):
                        return
                    self.trials = {k: t for k, t in self.trials.items() if time.monotonic()-t.seen < IDLE_SECONDS}
                    if self.active:
                        self.active.observe(frame, pts)
                    for trial in self.trials.values():
                        trial.observe(frame, pts)
                    self.frame = frame
                    self.condition.notify_all()
        except Exception:
            print("机位推理中断，请检查模型和运行环境。", file=sys.stderr)
        finally:
            self.stop()

    def read(self, data: dict) -> dict:
        """按会话注册试算，等待该会话处理完成的帧。避免旧请求将正式版本降级。"""
        with self.condition:
            now = time.monotonic()
            published = data["published"]
            if published and published["version"] > self.version:
                self.version = published["version"]
                self.active = Calculation(published["rule"])
            if (published and published["version"] != self.version) or (not published and self.version):
                return {"error": "version"}
            mode = data["mode"]
            after = data.get("after") if mode == "live" else None
            target = self.active if mode == "published" else None
            if mode == "trial":
                key = data["trialId"]
                target = self.trials.get(key)
                if not target and len(self.trials) >= MAX_TRIALS:
                    return {"error": "busy"}
                if not target or target.rule != data["rule"]:
                    target = self.trials[key] = Calculation(data["rule"])
                target.seen = now
            deadline = now + 8
            while self.alive:
                frame = self.frame
                if frame:
                    if target and any(frame[k] != target.rule[k] for k in ("width", "height")):
                        return {"error": "size"}
                    if self.version != (published["version"] if published else 0):
                        return {"error": "version"}
                    # 只取最新帧，慢客户端跳帧，快客户端等待新序号，重连后直接接受新会话。
                    fresh = not after or frame["session"] != after["session"] or frame["sequence"] > after["sequence"]
                    if fresh and (not target or target.stats is not None) and time.time()*1000-frame["at"] < 1800:
                        applied = None
                        if self.active and self.active.applied_at:
                            applied = dict(version=self.version, at=self.active.applied_at)
                        return {**frame, "applied": applied, "stats": target.stats if target else None}
                timeout = deadline - time.monotonic()
                if timeout <= 0:
                    break
                self.condition.wait(timeout)
            return {"error": "offline"}


class Pool:
    """按已授权机位复用采集和推理线程，限制边缘 CPU 并发。"""

    def __init__(self, config: dict):
        self.detector = Detector(config["model"])
        self.cameras: dict[tuple, Camera] = {}
        self.lock = threading.Lock()
        self.paths = set(config["paths"])
        self.base = "rtsp://{}:{}@127.0.0.1:18554/".format(config["user"], config["password"])

    def read(self, data: dict) -> dict:
        """仅允许启动时登记的网关内部路径。机位重新绑定不沿用上一条轨迹。"""
        path = data["path"]
        if path not in self.paths:
            return {"error": "offline"}
        key = (path, data["cameraId"])
        explicit = data["mode"] != "live"
        with self.lock:
            now = time.monotonic()
            self.cameras = {k: v for k, v in self.cameras.items() if v.alive}
            camera = self.cameras.get(key)
            if camera is None:
                if len(self.cameras) >= MAX_STREAMS:
                    # 视频墙不能挤掉其他观看者。标定、试算可优先使用仅有视频墙在看的最久未访问机位。
                    if not explicit:
                        return {"error": "busy"}
                    passive = (k for k, v in self.cameras.items()
                               if v.last_explicit is None or now - v.last_explicit >= IDLE_SECONDS)
                    victim = min(passive, key=lambda k: self.cameras[k].last_view, default=None)
                    if victim is None:
                        return {"error": "busy"}
                    self.cameras.pop(victim).stop()
                camera = self.cameras[key] = Camera(self.base+path, self.detector)
            # 在释放池锁前登记用途，避免另一台机位的请求淘汰正要开始的标定。
            camera.last_view = now
            if explicit:
                camera.last_explicit = now
        return camera.read(data)


class Handler(socketserver.StreamRequestHandler):
    """一次请求对应一行 JSON。原始异常与网关凭据不返回调用方。"""

    def handle(self) -> None:
        self.request.settimeout(10)
        try:
            data = json.loads(self.rfile.readline(1024*1024))
            result = self.server.pool.read(data)
            self.wfile.write(json.dumps(result, allow_nan=False).encode())
        except OSError:
            pass
        except Exception:
            self.wfile.write(b'{"error":"invalid"}')


def main() -> None:
    """同一私有目录只允许一个服务持锁，异常重启时回收陈旧套接字。"""
    stopping = False

    def stop(_signum: int, _frame: object) -> None:
        """终端和父进程可能同时发出退出信号，仅设置一次退出标记。"""
        nonlocal stopping
        stopping = True

    for sig in (signal.SIGINT, signal.SIGTERM):
        signal.signal(sig, stop)
    config = json.load(sys.stdin)
    path = Path(config["socket"])
    os.umask(0o077)
    with path.with_suffix(".lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        pool = Pool(config)
        path.unlink(missing_ok=True)
        with socketserver.ThreadingUnixStreamServer(str(path), Handler) as server:
            server.daemon_threads = True
            server.pool = pool
            server.timeout = .5
            print("本机 CPU 行人分析已就绪，按需启动机位。")
            try:
                while not stopping:
                    server.handle_request()
            finally:
                path.unlink(missing_ok=True)


if __name__ == "__main__":
    try:
        main()
    except Exception as error:
        print("无法启动分析服务。请检查权限、模型和重复进程。", type(error).__name__, file=sys.stderr)
        sys.exit(1)
