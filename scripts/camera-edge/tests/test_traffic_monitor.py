"""本机监控出口离线验收。仅使用临时目录、合成帧及真实 Unix 套接字，绝不访问实际摄像头。"""

import asyncio
import json
import math
import os
import select
import socket
import socketserver
import subprocess
import sys
import time
import unittest
from datetime import UTC, datetime
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Thread
from unittest.mock import patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("监控出口使用客流 CPU 运行时")

import cv2
import numpy as np
from inotify_simple import INotify, flags

from camera_edge import DETAIL_SIZE
from camera_edge.config import _publish, private_dir
from camera_edge.decoder import HEIGHT, WIDTH
from camera_edge.operations import _revision, operate, read_state
from monitor.bridge import Bridge
from traffic.aggregate import Meter
from traffic.analysis import LiveAnalysis, serve_analysis
from traffic.config import load_plan
from traffic.frames import subscribed
from traffic.live import LiveHeat, serve_heat
from traffic.maintenance import camera_access
from traffic.store import Store
from traffic.types import Track

_MASK = [[[0, 0], [.2, 0], [.2, 1], [0, 1]]]  # 测试第一路左侧遮挡。
_SCOPE = {"shop": "sample", "gateway": "local"}  # 临时店和网关。


def _setup(root: Path, *, continuous: bool = False) -> Path:
    """创建两台独立合成通道，至少包含最近三个已结束的统计桶。"""
    private_dir(root)
    if any(root.iterdir()):
        raise FileExistsError("合成验收需使用全新空目录")
    end = int(time.time()) // 300 * 300
    config = root / "plan.json"
    doc = dict(_SCOPE, start=end - 900, end=end + 3600, channels=[
        {"id": key, "label": label, "source_id": "source-" + key, "revision": 1, "authorized": True,
         "heatmap": True, "size": [1280, 720], "exclude": _MASK if key == "a" else [],
         "position_regions": [[[0, 0], [1, 0], [1, 1], [0, 1]]]}
        for key, label in (("a", "测试-01"), ("b", "测试-02"))])
    if continuous:
        doc.pop("end")
        doc["mode"] = "continuous"
        _publish(root / "edge.json", {"channels": [{"id": k, "source_id": "source-" + k} for k in "ab"]}, False)
        for key in "ab":
            # 测试替身只检查绑定文件是否存在，永不向地址发出请求。
            binding: dict[str, object] = {"kind": "rtsp", "url": f"rtsp://127.0.0.1:1/test-{key}"}
            _publish(root / f"{key}.source.json", binding, False)
            _publish(root / f"{key}.candidate.json", binding, False)
    _publish(config, doc, False)
    return config


def _advance(meter: Meter, start: int, until: int) -> None:
    """把合成观测推进到已结束秒，代次与两种合成画面源一致。"""
    channel = meter.channel
    epoch = "only" if channel.key == "a" else "second"
    for index in range((meter.second - start) * channel.fps, (until - start) * channel.fps):
        at = start + index / channel.fps
        meter.advance(at, contiguous=True)
        meter.quality["supplied_frames"] += 1
        meter.cursor = f"{epoch}.{index + 1}"
        # 入口双向通过，另一机位沿桌旁过道穿行。停顿与路线上下偏移均可复现。
        lane = index // 180
        offset = 17 * math.sin(lane * 7) + 6 * math.cos(index / 22)
        step = (min(25, max(6, abs(index // 3 % 60 - 30))) - 6) / 19
        if channel.key == "a":
            x = (222 if lane % 3 else 326) + offset + step * 23
            y = 95 + step * 179
        elif lane % 4 == 2:
            # 部分行人在两排座位之间横穿，在中间通道形成一条较弱的连接带。
            x = 155 + 211 * min(1, max(0, (step - .25) * 2)) + offset * .6
            y = 187 + 280 * (min(0, step - .25) + max(0, step - .75)) + offset * .3
        else:
            x = (167 if lane % 3 else 382) + offset - 24 * step
            y = 114 + step * 145
        meter.observe(at, [Track(1 + lane, (x - 18, y - 80, x + 18, y), .92, position_valid=True)])
    meter.advance(until, contiguous=True)


def _seed(config: Path, db: Path, live: LiveHeat | None = None) -> None:
    """使用真实计量规则和仓储写入合成脚点，可按当前时间继续补到完整秒。"""
    plan = load_plan(config)
    until = min(int(time.time()), plan.scheduled_end())
    with Store(db, plan.shop, plan.gateway) as store:
        for channel in plan.channels.values():
            _advance(Meter(channel, store, plan.start, plan.end, None, live=live), plan.start, until)


def _image(key: str) -> bytes:
    """两幅合成测试卡分别放置门口和桌椅参照物，用于检查热度对齐和遮挡效果。"""
    image = np.full((HEIGHT, WIDTH, 3), (190, 199, 198), np.uint8)
    for x in range(-64, WIDTH + 65, 84):
        cv2.line(image, (x, HEIGHT), (135 + x // 2, 0), (155, 169, 171))
    for y in (65, 96, 134, 182, 241, 314):
        cv2.line(image, (0, y), (WIDTH, y), (166, 176, 177))
    image[:67] = (62, 86, 106)
    if key == "a":
        image[:65, 136:432] = (193, 182, 151)
        for x in (182, 284, 386):
            cv2.line(image, (x, 0), (x, 64), (70, 62, 49), 5)
        image[76:118, 184:382] = (102, 91, 77)
        image[76:118:4, 184:382] = (88, 78, 61)
    else:
        for x in (49, 267, 472):
            for y in (130, 253):
                cv2.ellipse(image, (x + 8, y + 18), (69, 31), 0, 0, 360, (157, 169, 173), -1)
                for side in (-1, 1):
                    cv2.rectangle(image, (x - 24, y + side * 34 - 10), (x + 24, y + side * 34 + 10),
                                  (51, 82, 122), -1)
                cv2.ellipse(image, (x, y), (54, 29), 0, 0, 360, (42, 72, 99), -1)
                cv2.ellipse(image, (x, y - 6), (54, 29), 0, 0, 360, (199, 223, 242), -1)
                cv2.ellipse(image, (x, y - 6), (24, 12), 0, 0, 360, (127, 156, 182), 1)
                cv2.circle(image, (x, y - 9), 7, (61, 103, 54), -1)
    for x in (123, 442):
        cv2.circle(image, (x, 70), 16, (62, 101, 47), -1)
        cv2.circle(image, (x - 7, 67), 10, (93, 143, 83), -1)
    cv2.putText(image, f"DEMO / {key.upper()}", (219, 41), cv2.FONT_HERSHEY_SIMPLEX, .73,
                (243, 247, 248), 2, cv2.LINE_AA)
    return image.tobytes()


class _Source(socketserver.ThreadingUnixStreamServer):
    """可在单元测试中改变绑定、帧龄及在线状态的受控 P0 协议替身。"""

    def __init__(self, root: Path, config: Path | None = None, *, home: Path | None = None) -> None:
        """仅绑定临时目录内的 edge.sock，拒绝覆盖现有文件。"""
        super().__init__(str(root / "edge.sock"), _Serve)
        (root / "edge.sock").chmod(0o600)
        self.closed, self.stop = socket.socketpair()
        self.home = home
        self.config, self.next_seed = config, time.monotonic() + 30
        self.images = {k: _image(k) for k in ("a", "b")}
        self.age = 0
        self.seq: int | None = None
        self.online = True
        self.width = 1280
        self.source = "source-"
        self.after: list[str] = []

    def server_close(self) -> None:
        """模拟采集进程退出，唤醒所有长连接后等待处理线程回收。"""
        self.stop.close()
        super().server_close()
        self.closed.close()

    def service_actions(self) -> None:
        """仅在手动离线演示中持续补入合成统计，切换完整桶时仍可查看各时段。"""
        if self.config and time.monotonic() >= self.next_seed:
            self.next_seed = time.monotonic() + 30
            try:
                with camera_access(self.config.parent, self.config, load_plan(self.config)):
                    _seed(self.config, self.config.parent / "traffic.sqlite")
            except (BlockingIOError, PermissionError):
                # 进入取景或待复核时，合成演示同样只供帧，不追加统计。
                return

    def state(self, key: str) -> str:
        """在长期演示中模拟采集监督器对绑定与设备开关的响应。"""
        if self.home is not None:
            if not (self.home / f"{key}.source.json").is_file():
                return "unbound"
            if not read_state(self.home, key).enabled:
                return "disabled"
        return "online" if self.online else "offline"

    def response(self, key: str, after: str, detail: bool = False) -> tuple[dict[str, object], bytes]:
        """按 P0 实际协议提供状态、增量帧或失效信号。

        :param key: 合成机位或空状态查询。
        :param after: 客户端最后使用的游标。
        :param detail: 请求细节尺寸的同帧测试卡。
        :returns: 响应头及可选的紧凑 BGR24 帧。
        """
        if not key:
            rows = {name: {"state": self.state(name), "configured_fps": 5,
                           "last_seen_ms": int(time.time() * 1000) - self.age,
                           "media": {"source_width": self.width, "source_height": 720},
                           "last_frame_ms": self.age, "source_id": self.source + name}
                    for name in self.images}
            return {"ok": True, "channels": rows, "private_data": "do-not-forward"}, b""
        if key not in self.images or self.state(key) != "online":
            return {"ok": False, "reason": "unavailable"}, b""
        self.after = [*self.after[-19:], after]
        number = self.seq or time.monotonic_ns() // 200_000_000
        epoch = "only" if key == "a" else "second"
        cursor = f"{epoch}.{number}"
        if cursor == after:
            return {"ok": False, "reason": "unchanged"}, b""
        ready = time.monotonic_ns() - self.age * 1_000_000
        doc = {"ok": True, "width": WIDTH, "height": HEIGHT, "channel_id": key, "source_id": self.source + key,
               "cursor": cursor, "epoch": epoch, "seq": number, "time_base": [1, 90000], "pts": number * 18000,
               "source_width": self.width, "source_height": 720, "fps": 5, "configured_fps": 5,
               "pixel_format": "bgr24", "length": len(self.images[key]), "ready_mono_ns": ready,
               "recv_mono_ns": ready - 1_000_000, "observed_utc": datetime.now(UTC).isoformat()}
        pixels = self.images[key]
        if detail:
            image = np.frombuffer(pixels, np.uint8).reshape(HEIGHT, WIDTH, 3)
            pixels = cv2.resize(image, DETAIL_SIZE).tobytes()
            doc.update(width=DETAIL_SIZE[0], height=DETAIL_SIZE[1], length=len(pixels))
        return doc, pixels


class _Serve(socketserver.StreamRequestHandler):
    """处理单个 P0 测试请求。"""

    def handle(self) -> None:
        """模拟 P0 的窄消息头和分离的 BGR 数据。"""
        self.request.settimeout(1)
        if not isinstance(self.server, _Source):
            raise TypeError("错误的合成数据源")
        request = json.loads(self.rfile.readline(1024))
        try:
            if request == {"op": "status"}:
                self._status(self.server)
            elif request.get("op") == "subscribe":
                self._frames(self.server, request)
            else:
                meta, pixels = self.server.response(request["channel"], request["after"], request.get("detail") is True)
                self.wfile.write(json.dumps(meta).encode() + b"\n" + pixels)
        except OSError:
            return

    def _status(self, source: _Source) -> None:
        """首次返回目录，然后仅在演示机位配置变化时更新。

        :param source: 私有目录中的合成数据源。
        """
        with INotify() as watcher:
            if source.home:
                watcher.add_watch(source.home, flags.CLOSE_WRITE | flags.MOVED_TO | flags.DELETE)
            while True:
                rows = source.response("", "")[0]["channels"]
                self.wfile.write(json.dumps({"channels": rows}).encode() + b"\n")
                active, _, _ = select.select([self.request, source.closed, watcher], [], [])
                if watcher not in active:
                    return
                watcher.read()

    def _frames(self, source: _Source, request: dict[str, object]) -> None:
        """按合成 PTS 每 200 毫秒生成一帧，固定序号场景保持静止直至读者断开。

        :param source: 私有目录中的合成数据源。
        :param request: 同账号订阅的机位、源和游标。
        """
        key, mode, cursor = request["channel_id"], request["format"], request["after"]
        if not isinstance(key, str) or not isinstance(cursor, str):
            return
        while source.state(key) == "online":
            meta, pixels = source.response(key, cursor, mode == "detail")
            if pixels:
                if any(request.get(name) != meta[name] for name in ("source_id", "source_width", "source_height")):
                    return
                if mode == "native":
                    image = np.frombuffer(pixels, np.uint8).reshape(HEIGHT, WIDTH, 3)
                    pixels = cv2.resize(image, (source.width, 720)).tobytes()
                    meta.update(width=source.width, height=720, length=len(pixels))
                self.wfile.write(json.dumps(meta).encode() + b"\n" + pixels)
                cursor = str(meta["cursor"])
            delay = None if source.seq else (200_000_000 - time.monotonic_ns() % 200_000_000) / 1e9
            if select.select([self.request, source.closed], [], [], delay)[0]:
                return


class MonitorTest(unittest.TestCase):
    """在临时 Unix 套接字上验证真实出口进程的权限、时效、画面及聚合。"""

    def setUp(self) -> None:
        """独立的匿名临时计划和可控的 P0 协议替身。"""
        tmp = TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.config = _setup(self.root)
        self.plan = load_plan(self.config)
        self.edge = self.enterContext(_Source(self.root))
        thread = Thread(target=self.edge.serve_forever, args=(.02,))
        thread.start()
        self.addCleanup(thread.join)
        self.addCleanup(self.edge.shutdown)
        self.sock = self.root / "monitor.sock"
        self.db = self.root / "traffic.sqlite"
        self.frame = dict(_SCOPE, op="frame", channel="a", after="", version=self.plan.channels["a"].version)

    def _analysis_wait(self, *, revoke: bool) -> None:
        """真实 P0 已到下一帧时，HTTP 请求仍等待 P1 发布；唤醒后再次核验授权。

        :param revoke: 在已建立分析订阅后撤销本次计划。
        """
        bridge = Bridge(self.config, self.root, self.db, ["a"])
        live = LiveAnalysis(self.plan, home=self.root)
        self.enterContext(serve_analysis(self.root, live, lambda: True))
        live.read("a", "only", True)
        self.edge.seq = 10
        meta, pixels = self.edge.response("a", "")
        live.publish(subscribed(self.plan.channels["a"], meta, pixels, time.monotonic_ns()), pixels, [])
        data = dict(self.frame, op="analysis")
        first = bridge.respond(json.dumps(data).encode())
        self.assertEqual(first.meta["cursor"], "only.10")
        data["after"] = "only.10"
        line = json.dumps(data).encode()
        self.edge.seq = 11
        self.assertEqual(bridge.respond(line).meta["reason"], "unchanged")
        registered = Event()
        original = live.subscribe

        def subscribe(key: str, epoch: str, image: bool) -> int:
            """保留真实 Unix 订阅，仅通知用例可以交付延后的分析结果。"""
            event = original(key, epoch, image)
            registered.set()
            return event

        async def scenario() -> None:
            """先等订阅实际建立，再发布分析；没有推理竞速或反复取源帧。"""
            async with asyncio.timeout(2):
                task = asyncio.create_task(bridge.preview(line))
                try:
                    self.assertTrue(await asyncio.to_thread(registered.wait, .8))
                    self.assertFalse(task.done())
                    if revoke:
                        self.config.write_bytes(self.config.read_bytes())
                    meta, pixels = self.edge.response("a", "")
                    live.publish(subscribed(self.plan.channels["a"], meta, pixels, time.monotonic_ns()), pixels, [])
                    reply = await task
                    if revoke:
                        self.assertEqual(reply.meta, {"ok": False, "reason": "denied"})
                    else:
                        self.assertEqual((reply.meta["cursor"], reply.meta["boxes"]), ("only.11", []))
                        self.assertTrue(reply.jpeg)
                finally:
                    if not task.done():
                        task.cancel()
                        await asyncio.gather(task, return_exceptions=True)

        with (patch.object(live, "subscribe", side_effect=subscribe),
              patch("monitor.bridge.sample_frames", side_effect=AssertionError("分析须等待 P1 通知"))):
            asyncio.run(scenario())

    def test_http_analysis_waits_for_inference(self) -> None:
        """P0 先到而 P1 后完成时，仍交付新分析帧，不能立即返回 unchanged。"""
        self._analysis_wait(revoke=False)

    def test_http_analysis_wait_rechecks_authorization(self) -> None:
        """等待期间撤权必须拒绝，不能被正常等待的 204 吞掉。"""
        self._analysis_wait(revoke=True)

    def test_http_analysis_wait_is_bounded(self) -> None:
        """分析没有初值或后续发布时只等一次总期限，不忙轮询，也不伪造空场。"""
        bridge = Bridge(self.config, self.root, self.db, ["a"])
        live = LiveAnalysis(self.plan, home=self.root)
        self.enterContext(serve_analysis(self.root, live, lambda: True))
        self.edge.seq = 10
        line = json.dumps(dict(self.frame, op="analysis", after="only.10")).encode()
        started = time.monotonic()
        with patch("monitor.bridge.sample_frames", side_effect=AssertionError("分析须等待 P1 通知")):
            reply = asyncio.run(bridge.preview(line))
        elapsed = time.monotonic() - started
        self.assertGreaterEqual(elapsed, 1.1)
        self.assertLess(elapsed, 2)
        self.assertEqual(reply.meta, {"ok": False, "reason": "unchanged"})
        self.assertFalse(reply.jpeg)

    def _start(self, *options: str) -> None:
        """真实监听端仅准入第一路，刻意隐藏第二路。"""
        self.process = subprocess.Popen([
            sys.executable, "-B", "-m", "monitor", "--config", str(self.config), "--runtime", str(self.root),
            "--socket", str(self.sock), "--db", str(self.db), "--allow-channel", "a", *options,
        ], stdin=subprocess.DEVNULL)
        self.addCleanup(self._stop)
        deadline = time.monotonic() + 15
        while not self.sock.is_socket():
            self.assertIsNone(self.process.poll(), "监控适配服务启动失败")
            self.assertLess(time.monotonic(), deadline)
            time.sleep(.02)

    def _stop(self) -> None:
        """按正常停止信号回收临时进程并校验套接字清理。"""
        if self.process.poll() is None:
            self.process.terminate()
        try:
            self.assertEqual(self.process.wait(5), 0)
        except subprocess.TimeoutExpired:
            self.process.kill()
            self.process.wait()
            raise
        self.assertFalse(self.sock.exists())

    def _request(self, request: object) -> tuple[dict[str, object], bytes]:
        """模拟工作台 API，校验每个连接恰好发出一行元数据和声明长度的数据。"""
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as peer:
            peer.settimeout(2)
            peer.connect(str(self.sock))
            peer.sendall(json.dumps(request).encode() + b"\n")
            with peer.makefile("rb") as f:
                header = json.loads(f.readline(131072))
                payload = f.read(1_000_000)
        self.assertEqual(len(payload), header.get("length", 0))
        return header, payload

    def test_permission_and_mask(self) -> None:
        """拒绝越权输入，遮挡后才向工作台交付 JPEG，断流与重连不得复用旧图。"""
        self._start()
        self.assertEqual(self.sock.stat().st_mode & 0o777, 0o600)
        listing = self._request(dict(_SCOPE, op="list"))[0]
        self.assertEqual(listing, {"ok": True, "channels": [
            {"id": "a", "label": "测试-01", "version": self.frame["version"], "heatmap": True, "online": True}]})
        for bad in ({"shop": "other"}, {"gateway": "other"}, {"channel": "b"}, {"channel": ""},
                    {"version": "old"}, {"op": "spawn"}, {"url": "file"}, {"after": "strange"}):
            result, data = self._request({**self.frame, **bad})
            self.assertFalse(result["ok"])
            self.assertFalse(data)
        self.edge.seq = 1
        meta, data = self._request(self.frame)
        self.assertEqual((meta["width"], meta["height"]), (1280, 720))
        self.assertNotIn("source", str(meta))
        image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_COLOR)
        if image is None:
            self.fail("监控出口缺少可解码的 JPEG")
        self.assertEqual(image.shape, (HEIGHT, WIDTH, 3))
        self.assertLess(image[:, :80].max(), 3)
        self.assertGreater(image[:, 120:].mean(), 60.)
        self.assertEqual(self._request(self.frame)[1], data)
        self.assertEqual(self.edge.after, ["", "only.1"])
        self.assertEqual(self._request(dict(self.frame, after=meta["cursor"]))[0]["reason"], "unchanged")
        self.edge.online = False
        self.assertEqual(self._request(self.frame), ({"ok": False, "reason": "unavailable"}, b""))
        self.edge.online = True
        self.edge.width = 1920
        self.assertFalse(self._request(self.frame)[0]["ok"])
        self.edge.width = 1280
        self.edge.source = "unexpected-"
        self.assertFalse(self._request(self.frame)[0]["ok"])
        self.edge.source = "source-"
        self.edge.age = 1200
        self.assertFalse(self._request(self.frame)[0]["ok"])
        self.edge.age = 1
        self.edge.seq = 2
        self.assertEqual(self._request(self.frame)[0]["cursor"], "only.2")
        self.config.unlink()
        self.assertEqual(self.process.wait(3), 0)

    def test_live_snapshot(self) -> None:
        """模拟源的实时代次贯穿监控短连接与 P1 内存，授权结束不能退回旧五分钟热图。"""
        self._start()
        query = dict(_SCOPE, op="heat", channel="a", version=self.frame["version"], period="5m", metric="dwell")
        self.assertFalse(self._request(query)[0]["ok"])
        live = LiveHeat(self.plan, self.plan.start)
        _seed(self.config, self.db, live)

        def available() -> bool:
            """只为本测试创建的临时授权提供服务。"""
            return self.config.exists()

        with serve_heat(self.root, live, available):
            for period in ("15m", "1h", "today"):
                self.assertEqual(self._request(dict(query, period=period))[0]["reason"], "unavailable")
            response, body = self._request(query)
            self.assertEqual(body, b"")
            self.assertTrue(response["ok"])
            report = response["heat"]
            self.assertIsInstance(report, dict)
            assert isinstance(report, dict)
            self.assertEqual(report["exclude"], _MASK)
            self.assertIsNone(report["reference"])
            self.assertLessEqual(time.time() - report["end"], 7)
            self.assertEqual(report["status"], "ok")
            self.assertGreater(sum(report["values"]), 0)
            self.assertTrue(all(not report["values"][cell] for cell in report["blocked"]))
            self.edge.online = False
            self.assertFalse(self._request(query)[0]["ok"])
            self.edge.online = True
        self.assertFalse(self._request(query)[0]["ok"])

    def test_managed_preview(self) -> None:
        """长期管理操作经实际监控出口生效。暂停分析不丢画面，停用设备同时阻断画面。"""
        home = self.root / "config"
        home.mkdir(mode=0o700)
        self.edge.home = home
        self.config = _setup(home, continuous=True)
        plan = load_plan(self.config)
        live = LiveHeat(plan, plan.start, home=home)
        live.set_analysis("a", True, plan.start, _revision(home, "a"))
        with Store(self.db, plan.shop, plan.gateway) as store:
            meter = Meter(plan.channels["a"], store, plan.start, plan.end, None, live=live)
            _advance(meter, plan.start, int(time.time()))
        self._start()

        def action(name: str) -> None:
            """使用当前列表提供的操作版本执行指定合成机位的单次操作。"""
            rows = self._request(dict(_SCOPE, op="list"))[0]["channels"]
            self.assertIsInstance(rows, list)
            assert isinstance(rows, list)
            operate(home, "a", "source-a", name, rows[0]["device"]["revision"])

        query = dict(_SCOPE, op="heat", channel="a", version=self.frame["version"], period="5m", metric="dwell")
        with serve_heat(self.root, live, self.config.exists):
            self.assertTrue(self._request(query)[0]["ok"])
            action("pause")
            self.assertTrue(self._request(self.frame)[1])
            self.assertEqual(self._request(query)[0]["reason"], "unavailable")
            action("analyze")
            self.assertEqual(self._request(query)[0]["reason"], "unavailable")
            live.set_analysis("a", True, int(time.time()), _revision(home, "a"))
            report = self._request(query)[0]["heat"]
            self.assertIsInstance(report, dict)
            assert isinstance(report, dict)
            self.assertEqual(report["status"], "missing")
            action("disable")
            self.assertEqual(self._request(self.frame)[0]["reason"], "unavailable")
            action("enable")
            self.assertTrue(self._request(self.frame)[1])
            action("remove")
            self.assertEqual(self._request(self.frame)[0]["reason"], "unavailable")

    def test_aggregate_only(self) -> None:
        """热度以真实 SQLite 汇总作答，拒绝临时轨迹、其他通道及任意查询窗口。"""
        self._start("--offline-heat")
        _seed(self.config, self.db)
        query = dict(_SCOPE, op="heat", channel="a", version=self.frame["version"], period="15m", metric="dwell")
        for field in ({"channel": "b"}, {"metric": "trajectory"}, {"period": "1s"}, {"start": 0}):
            self.assertFalse(self._request({**query, **field})[0]["ok"])
        response, body = self._request(query)
        self.assertEqual(body, b"")
        self.assertTrue(response["ok"])
        heat = response["heat"]
        self.assertIsInstance(heat, dict)
        assert isinstance(heat, dict)
        self.assertEqual(heat["status"], "ok")
        self.assertEqual(heat["exclude"], _MASK)
        self.assertEqual(len(heat["values"]), heat["width"] * heat["height"])
        self.assertTrue(heat["blocked"])
        self.assertTrue(all(not heat["values"][i] for i in heat["blocked"]))
        self.assertGreater(sum(heat["values"]), 0)
        self.edge.online = False
        self.assertFalse(self._request(query)[0]["ok"])

    def test_peer_credential(self) -> None:
        """拥有文件访问权的进程也不能替代明确绑定的 Web 账号。"""
        shared = self.root / "shared"
        shared.mkdir()
        shared.chmod(0o710)
        self.sock = shared / "monitor.sock"
        self._start("--web-uid", str(os.getuid() + 1))
        self.assertEqual(self.sock.stat().st_mode & 0o777, 0o660)
        with socket.socket(socket.AF_UNIX) as peer:
            peer.settimeout(2)
            peer.connect(str(self.sock))
            self.assertEqual(peer.recv(1), b"")
        self.assertIsNone(self.process.poll())

    def test_opt_in_and_revoke(self) -> None:
        """预览需单独批准，授权开启预览不会自动开启热度；计划变化时不能复用已编码图。"""
        for keys in ([], ["a", "a"], ["absent"]):
            with self.assertRaises(PermissionError):
                Bridge(self.config, self.root, self.db, keys)
        doc = json.loads(self.config.read_bytes())
        del doc["channels"][0]["heatmap"]
        self.config.write_text(json.dumps(doc))
        bridge = Bridge(self.config, self.root, self.db, ["a"])
        scope = dict(_SCOPE, channel="a", version=bridge.plan.channels["a"].version)
        query = json.dumps(dict(scope, op="heat", period="15m", metric="dwell")).encode()
        self.assertEqual(bridge.respond(query).meta["reason"], "denied")
        frame = json.dumps(dict(scope, op="frame", after="")).encode()
        self.assertTrue(bridge.respond(frame).jpeg)
        self.config.chmod(0o644)
        self.assertEqual(bridge.respond(frame).meta, {"ok": False, "reason": "denied"})
        self.assertFalse(bridge.respond(frame).jpeg)

    def _run_monitor(self, *args: str) -> int:
        """运行应立即退出的本机命令，意外进入服务状态视为失败。"""
        result = subprocess.run([
            sys.executable, "-B", "-m", "monitor", "--config", str(self.config), "--runtime", str(self.root),
            "--db", str(self.db), *args,
        ], check=False, timeout=5, capture_output=True)
        return result.returncode

    def test_shared_readers(self) -> None:
        """两种常规进程可并存；只要普通预览仍在运行，独占维护不得开始或修改复核记录。"""
        self._start()
        self.assertFalse(self._request(dict(_SCOPE, op="install-list"))[0]["ok"])
        self.assertFalse(self._request(dict(self.frame, op="install-frame"))[0]["ok"])
        with camera_access(self.root, self.config, self.plan):
            self.assertEqual(self._run_monitor("--socket", str(self.root / "install.sock"),
                                               "--allow-channel", "a", "--install"), 2)
        restarted = self.root / "restarted"
        restarted.mkdir(mode=0o700)
        with self.assertRaises(BlockingIOError), camera_access(restarted, self.config, self.plan, task="a"):
            self.fail("重建 P0 运行目录不能绕过原计划的共享锁")
        self.assertFalse(list(self.root.glob(".maintenance.*")))
        self.assertTrue(self._request(self.frame)[1])

    def test_install_and_approve(self) -> None:
        """单路取景与真实 P1 入口互斥。结束后须人工核准新修订，禁止静默恢复、回退或同版改动。"""
        opts = ("--socket", str(self.sock), "--allow-channel", "a")
        self.assertEqual(self._run_monitor(*opts, "--install", "--allow-channel", "b"), 2)
        self._start("--install")
        install = dict(_SCOPE, op="install-list")
        self.assertEqual(self._request(install)[0]["channels"], [
            {"id": "a", "label": "测试-01", "version": self.frame["version"], "online": True, "heatmap": False}])
        self.assertTrue(self._request(dict(self.frame, op="install-frame"))[1])
        listing = dict(_SCOPE, op="list")
        self.assertEqual(self._request(listing), ({"ok": False, "reason": "maintenance"}, b""))
        for request in (self.frame, dict(listing, shop="other"), dict(listing, gateway="other"),
                        dict(listing, channel="a"), {"shop": "sample", "op": "list"}, dict(install, op="heat"),
                        dict(self.frame, channel="b", op="install-frame")):
            self.assertEqual(self._request(request), ({"ok": False, "reason": "denied"}, b""))
        active = subprocess.run([
            sys.executable, "-B", "-m", "traffic", "--config", str(self.config), "--db", str(self.db),
            "--model", str(self.root / "absent.xml"), "serve", "--runtime", str(self.root),
        ], check=False, capture_output=True, timeout=5)
        self.assertIn(b"BlockingIOError", active.stderr)
        self.assertFalse(self.db.exists())
        self.assertEqual(self._run_monitor("--socket", str(self.root / "other.sock"), "--allow-channel", "a"), 2)
        self._stop()
        marker = self.root / ".maintenance.sample.local.json"
        self.assertEqual(marker.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self._run_monitor(*opts), 2)
        self.assertEqual(self._run_monitor("--allow-channel", "a", "--approve-revision", "1"), 2)
        doc = json.loads(self.config.read_bytes())
        doc["channels"][0]["revision"] = 2
        self.config.write_text(json.dumps(doc))
        self.assertEqual(self._run_monitor(*opts), 2)
        self.assertEqual(self._run_monitor("--allow-channel", "b", "--approve-revision", "2"), 2)
        self.assertEqual(self._run_monitor("--allow-channel", "a", "--approve-revision", "2"), 0)
        with camera_access(self.root, self.config, load_plan(self.config)):
            pass
        for revision in (1, 2):
            doc["channels"][0].update(revision=revision, exclude=[])
            self.config.write_text(json.dumps(doc))
            with self.assertRaises(PermissionError), camera_access(self.root, self.config, load_plan(self.config)):
                self.fail("复核版本必须绑定已确认的遮挡策略")


def _live_fixture(root: Path, config: Path) -> None:
    """同时提供假 P0 和 P1 内存热度。预览桥与原尺寸媒体源由独立测试进程启动。"""
    plan = load_plan(config)
    live = LiveHeat(plan, plan.start, home=config.parent)

    def allowed() -> bool:
        """生成器仅在原合成授权有效期内运行。"""
        return plan.active(time.time()) and load_plan(config) == plan

    with camera_access(root, config, plan), Store(root / "traffic.sqlite", plan.shop, plan.gateway) as store:
        meters = [Meter(c, store, plan.start, plan.end, None, live=live) for c in plan.channels.values()]
        for meter in meters:
            _advance(meter, plan.start, int(time.time()))
        home = config.parent if plan.mode == "continuous" else None
        with _Source(root, home=home) as source, serve_heat(root, live, allowed):
            source.timeout = .1
            while allowed():
                source.handle_request()
                until = int(time.time())
                if plan.end is not None:
                    until = min(until, plan.end)
                for meter in meters:
                    if home is not None:
                        key = meter.channel.key
                        enabled = source.state(key) == "online" and read_state(home, key).analysis
                        live.set_analysis(key, enabled, until, _revision(home, key))
                        if not enabled:
                            meter.advance(until)
                            continue
                    _advance(meter, plan.start, until)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] in ("--fixture", "--live-fixture", "--continuous-fixture"):
        os.umask(0o077)
        root = Path(sys.argv[2])
        if sys.argv[1] == "--continuous-fixture":
            # 与部署一致，运行目录的长期维护锁与配置目录的短时写锁须彼此独立。
            private_dir(root)
            if any(root.iterdir()):
                raise FileExistsError("合成验收需使用全新空目录")
            (root / "config").mkdir(mode=0o700)
            config = _setup(root / "config", continuous=True)
        else:
            config = _setup(root)
        if sys.argv[1] != "--fixture":
            _live_fixture(root, config)
            sys.exit(0)
        _seed(config, root / "traffic.sqlite")
        with _Source(root, config) as fixture:
            fixture.serve_forever()
    else:
        unittest.main()
