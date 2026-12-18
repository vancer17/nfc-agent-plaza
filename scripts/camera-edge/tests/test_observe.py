"""独立验收窗口的本地 Unix 订阅、来源校验、降档及时间缺口回归。"""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from socketserver import StreamRequestHandler, UnixStreamServer
from tempfile import TemporaryDirectory
from threading import Thread
from time import CLOCK_BOOTTIME, monotonic_ns
from unittest.mock import patch

from camera_edge.decoder import HEIGHT, WIDTH
from camera_edge.observe import _Coverage, _Probe, observe

_SIZE = WIDTH * HEIGHT * 3  # 单张测试卡的 BGR24 字节数。


def _meta(seq: int, now: int, *, key: str = "front", epoch: str = "initial") -> dict[str, object]:
    """为测试卡构造正常的时间戳和身份，允许指定不同通道或新会话。"""
    return {
        "ok": True, "source_id": "fixture", "channel_id": key, "epoch": epoch,
        "seq": seq, "cursor": f"{epoch}.{seq}", "pts": seq, "time_base": [1, 5],
        "configured_fps": 5, "fps": 5, "width": WIDTH, "height": HEIGHT,
        "pixel_format": "bgr24", "length": _SIZE, "recv_mono_ns": now - 1,
        "ready_mono_ns": now,
    }


class _Publisher(StreamRequestHandler):
    """两条合成通道共用同一套真实 Unix 帧协议，其中一路永远只有第一帧。"""

    def handle(self) -> None:
        """按照调用方提供的游标返回新帧，未更新的通道不传输图像。"""
        data = json.loads(self.rfile.readline())
        now = monotonic_ns()
        seq = now // 200_000_000 if data["channel"] == "front" else 1
        frame = _meta(seq, now, key=data["channel"])
        if frame["cursor"] == data["after"]:
            self.wfile.write(b'{"ok":false}\n')
        else:
            self.wfile.write(json.dumps(frame).encode() + b"\n" + bytes(_SIZE))


class ObserveTest(unittest.TestCase):
    """计划时长固定，不能因重复帧、停机或跨代消息抬高可用率。"""

    def _window(self, seconds: int, suspended: int = 0, wrong: int = -1, *,
                updates: list[dict[str, object]] | None = None) -> dict[str, object]:
        """为指定时长的观测窗口注入休眠或一次串流，无需改变宿主机时间。"""
        step = 0
        card = bytes(_SIZE)

        def awake() -> int:
            """为消费耗时提供与解码端相同的单调时钟。"""
            return 1_000_000_000 + step * 200_000_000

        def boot(clock: int) -> int:
            """第一秒结束后插入指定的休眠时长，只影响含挂起时间的计划时钟。"""
            self.assertEqual(clock, CLOCK_BOOTTIME)
            return awake() + (suspended * 1_000_000_000 if step >= 5 else 0)

        def poll(runtime: Path, key: str, after: str) -> tuple[dict[str, object], bytes]:
            """每次读取一张新帧，使帧龄只受清醒时间影响。"""
            return _meta(step + 1, awake() - 999_999, key="side" if step == wrong else key), card

        def advance(delay: float) -> None:
            """每次模拟等待后推进一个源帧周期。"""
            nonlocal step
            step += 1

        with (patch("camera_edge.observe.clock_gettime_ns", boot),
              patch("camera_edge.observe.monotonic_ns", awake),
              patch("camera_edge.observe.request", poll),
              patch("camera_edge.observe.sleep", advance)):
            return observe(Path("."), {"front": 5}, seconds,
                           progress_every=1 if updates is not None else None,
                           on_progress=updates.append if updates is not None else None)

    def test_progress_across_suspend(self) -> None:
        """只报告已结算秒，睡眠空窗逐段计入累计统计，不重复消费或提前放行。"""
        updates: list[dict[str, object]] = []
        result = self._window(4, suspended=2, updates=updates)
        self.assertEqual([row["elapsed_seconds"] for row in updates], [1, 2, 3, 4])
        for row, frames, gap in zip(updates, (5, 5, 5, 10), (0, 1, 2, 2), strict=True):
            self.assertEqual(row["planned_seconds"], 4)
            self.assertNotIn("full_72h", row)
            channels, paired = row["channels"], row["paired"]
            assert isinstance(channels, dict) and isinstance(paired, dict)
            self.assertEqual(channels["front"]["frames"], frames)
            self.assertEqual(paired["longest_gap_s"], gap)
        self.assertEqual(result["channels"], updates[-1]["channels"])
        self.assertEqual(result["paired"], updates[-1]["paired"])

    def test_progress_cli_offline(self) -> None:
        """本地服务全程离线也输出按行进度，标准输出仍是唯一的最终报告。"""
        with TemporaryDirectory() as folder:
            config = Path(folder) / "edge.json"
            config.write_bytes(Path("example.json").read_bytes())
            config.chmod(0o600)
            command = [sys.executable, "-B", "-m", "camera_edge", "--home", folder, "--runtime", folder,
                       "observe", "--seconds", "1", "--progress-every"]
            rejected = subprocess.run([*command, "0"], check=False, capture_output=True, timeout=5)
            self.assertEqual(rejected.returncode, 2)
            completed = subprocess.run([*command, "1"], check=False, capture_output=True, timeout=5)
        self.assertEqual(completed.returncode, 1)
        self.assertEqual(len(completed.stderr.splitlines()), 1)
        progress, final = json.loads(completed.stderr), json.loads(completed.stdout)
        self.assertEqual(progress["elapsed_seconds"], 1)
        self.assertEqual(progress["paired"]["longest_gap_s"], 1)
        self.assertEqual(progress["channels"], final["channels"])
        self.assertNotIn("elapsed_seconds", final)
        self.assertFalse(final["passed"])

    def test_suspended_window(self) -> None:
        """模拟两秒系统休眠，仅计划时钟跳过空窗，单调时钟仍正确度量每帧一毫秒。"""
        result = self._window(4, suspended=2)
        channels, joint = result["channels"], result["paired"]
        assert isinstance(channels, dict) and isinstance(joint, dict)
        self.assertEqual(channels["front"]["frames"], 10)
        self.assertEqual(channels["front"]["p95_ms"], 1)
        self.assertEqual(channels["front"]["longest_gap_s"], 2)
        self.assertEqual(joint["availability"], 0.5)
        self.assertEqual(joint["longest_gap_s"], 2)
        self.assertFalse(result["passed"])

    def test_invalid_frame_fails_acceptance(self) -> None:
        """即使剩余秒数足以通过覆盖率门槛，发生一次串流也不能通过联合验收。"""
        result = self._window(200, wrong=15)
        channels, joint = result["channels"], result["paired"]
        assert isinstance(channels, dict) and isinstance(joint, dict)
        self.assertEqual(channels["front"]["invalid"], 1)
        self.assertEqual(joint["availability"], 0.995)
        self.assertFalse(joint["passed"])
        self.assertFalse(result["passed"])

    def test_live_and_stalled_channels(self) -> None:
        """按真实游标订阅两条本地通道，其中一条停止更新时仅对照路达标。"""
        with (
            TemporaryDirectory() as runtime,
            UnixStreamServer(str(Path(runtime) / "edge.sock"), _Publisher) as server,
        ):
            worker = Thread(target=server.serve_forever, args=(0.05,))
            worker.start()
            try:
                result = observe(Path(runtime), {"front": 5, "frozen": 5}, 1)
            finally:
                server.shutdown()
                worker.join()
        self.assertFalse(result["passed"])
        self.assertFalse(result["full_72h"])
        channels, paired = result["channels"], result["paired"]
        assert isinstance(channels, dict) and isinstance(paired, dict)
        self.assertTrue(channels["front"]["passed"])
        self.assertEqual(channels["frozen"]["frames"], 1)
        self.assertEqual(paired["valid_seconds"], 0)
        self.assertEqual(paired["longest_gap_s"], 1)

    def test_offline_window(self) -> None:
        """服务套接字完全缺失时也应完整观察并记录每一秒，不制造零延迟。"""
        with TemporaryDirectory() as runtime:
            result = observe(Path(runtime), {"front": 5}, 1)
        channels = result["channels"]
        assert isinstance(channels, dict)
        info = channels["front"]
        self.assertGreater(info["request_errors"], 0)
        self.assertEqual(info["availability"], 0)
        self.assertIsNone(info["p95_ms"])
        self.assertFalse(result["passed"])

    def test_repeated_cross_channel_and_invalid_pts(self) -> None:
        """旧游标只计一次，串路、错误设备、时间倒退和截断图像均不计入。"""
        probe = _Probe("front", 5, "fixture")
        probe.consume(_meta(1, 10), _SIZE, 20)
        probe.consume(_meta(1, 10), _SIZE, 30)
        for invalid in ({"channel_id": "side"}, {"source_id": "wrong"}, {"pts": 1},
                        {"seq": 1}, {"time_base": [1, 0]}, {"configured_fps": 2},
                        {"fps": 6}, {"cursor": "initial.1"}, {"ok": False}):
            with self.assertRaises(ValueError):
                probe.consume({**_meta(2, 40), **invalid}, _SIZE, 50)
        with self.assertRaises(ValueError):
            probe.consume(_meta(3, 60), _SIZE - 1, 70)
        self.assertFalse(probe.finish_second())
        self.assertEqual(probe.frames, 1)

    def test_epoch_and_rate(self) -> None:
        """验收以固定配置为准，重连和降档当秒即使收到足量帧也要单列。"""
        probe = _Probe("front", 5, "fixture")
        for seq in range(1, 5):
            probe.consume(_meta(seq, seq + 1), _SIZE, 10)
        self.assertTrue(probe.finish_second())
        for seq in range(1, 6):
            probe.consume(_meta(seq, seq + 20, epoch="new"), _SIZE, 30)
        self.assertFalse(probe.finish_second())
        for seq in range(6, 11):
            probe.consume({**_meta(seq, seq + 40, epoch="new"), "fps": 4}, _SIZE, 51)
        self.assertFalse(probe.finish_second())
        self.assertEqual(probe.reconnects, 1)
        self.assertEqual(probe.degraded_seconds, 1)

    def test_late_frames_and_percentiles(self) -> None:
        """帧龄按接收至像素读完计算，超时帧不计入有效帧且保留在长尾统计中。"""
        probe = _Probe("front", 5, None)
        for seq in range(1, 101):
            delay = 500 if seq <= 95 else 1001
            probe.consume(_meta(seq, seq + 1), _SIZE, seq + delay * 1_000_000)
        self.assertFalse(probe.finish_second())
        result = probe.report(1)
        self.assertEqual(result["frames"], 95)
        self.assertEqual(result["late_frames"], 5)
        self.assertEqual(result["p95_ms"], 500)
        self.assertEqual(result["p99_ms"], 1001)

    def test_window_thresholds(self) -> None:
        """覆盖率恰好 99.5% 可通过，但连续中断超过 60 秒必须失败。"""
        coverage = _Coverage()
        for i in range(12000):
            coverage.tick(i >= 60)
        self.assertTrue(coverage.report(12000)["passed"])
        for i in range(20000):
            coverage.tick(i >= 61)
        self.assertFalse(coverage.report(32000)["passed"])
