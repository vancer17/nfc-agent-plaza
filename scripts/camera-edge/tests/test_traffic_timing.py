"""交付时序回归。真实录像解码、原生跟踪与临时账本共同核对时间语义，不连接现场服务。"""

import json
import subprocess
import time
import unittest
from dataclasses import replace
from fractions import Fraction
from hashlib import sha256
from importlib.util import find_spec
from pathlib import Path
from queue import SimpleQueue
from tempfile import TemporaryDirectory
from threading import Event
from unittest.mock import Mock, patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("时间回归需要客流 CPU 环境")

from camera_edge.config import _publish
from tests.test_traffic_pipeline import _camera, _plan
from traffic.config import load_plan
from traffic.engine import Engine
from traffic.frames import Sample, replay
from traffic.guard import PlanGuard
from traffic.inference import Box, Detector
from traffic.service import _session, _Slot, _Subscriptions
from traffic.store import Store
from traffic.types import Track


class ReplayTimingTests(unittest.TestCase):
    """交付 sidecar 必须绑定录像帧，不能用理想源时序覆盖实际交付证据。"""

    def setUp(self) -> None:
        """为每例建立双路短录像，所有输出仅写临时私有目录。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.plan = _plan(_camera("a"), _camera("b"), duration=3)
        clip = self.root / "clip.mkv"
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                        "color=blue:size=1280x720:rate=20", "-t", "0.6", "-threads", "1", "-c:v", "libx264",
                        str(clip)], check=True, timeout=15)
        self.manifest = self.root / "manifest.json"
        document = {"clips": [{"channel": key, "source_id": "cam-" + key, "file": clip.name,
                               "epoch": "sample", "first_utc": self.plan.start,
                               "sha256": sha256(clip.read_bytes()).hexdigest()} for key in "ab"]}
        self.manifest.write_text(json.dumps(document))
        self.manifest.chmod(0o600)
        frames = list(replay(self.plan, self.manifest))
        by_channel = {key: [frame for frame in frames if frame.channel == key] for key in "ab"}
        self.order = [by_channel["b"][0], by_channel["b"][1], by_channel["a"][0],
                      by_channel["a"][1], by_channel["b"][2], by_channel["a"][2]]
        self.header = {"schema": "tracking-timing-v1", "manifest_sha256": sha256(self.manifest.read_bytes()).hexdigest()}
        self.rows: list[dict[str, object]] = [
            {"channel": frame.channel, "epoch": frame.epoch, "seq": frame.seq + 100,
             "pts": {"num": str(frame.pts.numerator), "den": frame.pts.denominator},
             "utc": self.plan.start + offset, "delivery_mono_ns": str(10_000 + index)}
            for index, (frame, offset) in enumerate(zip(self.order, (.1, .7, .3, .6, .8, .9), strict=True))]
        self.timing = self.root / "timing.jsonl"

    def write_timing(self, rows: list[dict[str, object]], header: dict[str, str] | None = None) -> None:
        """只序列化本例的交付证据，保持录像清单摘要不变。"""
        self.timing.write_text("\n".join(json.dumps(row) for row in [header or self.header, *rows]) + "\n")
        self.timing.chmod(0o600)

    def test_actual_delivery_order_and_clock_are_preserved(self) -> None:
        """交付次序可跨路偏移，UTC可抖动，帧身份仍须匹配真实解码的源PTS。"""
        self.write_timing(self.rows)
        result = list(replay(self.plan, self.manifest, timing=self.timing))
        self.assertEqual([frame.channel for frame in result], [frame.channel for frame in self.order])
        self.assertEqual([frame.pts for frame in result], [frame.pts for frame in self.order])
        self.assertEqual([frame.seq for frame in result], [frame.seq + 100 for frame in self.order])
        self.assertEqual([frame.utc for frame in result], [row["utc"] for row in self.rows])
        self.assertEqual([frame.delivery_mono_ns for frame in result], list(range(10_000, 10_006)))
        self.assertTrue(all(frame.received == 0 and frame.native for frame in result))

    def test_ideal_replay_cannot_use_an_unbounded_realtime_plan(self) -> None:
        """没有现场交付时钟的理想录像必须有明确截止，不能冒充长期实时输入。"""
        with self.assertRaisesRegex(ValueError, "限时"):
            list(replay(replace(self.plan, end=None), self.manifest))

    def test_missing_extra_wrong_frame_and_clock_are_rejected(self) -> None:
        """时序证据不得删帧、补帧、换录像或把退序单调时间冒充真实交付。"""
        malformed = [
            self.rows[:-1], self.rows + [self.rows[-1]],
            [{**self.rows[0], "epoch": "other"}, *self.rows[1:]],
            [{**self.rows[0], "pts": {"num": "1", "den": 5}}, *self.rows[1:]],
            [self.rows[0], {**self.rows[1], "seq": 101}, *self.rows[2:]],
            [self.rows[0], {**self.rows[1], "delivery_mono_ns": "9999"}, *self.rows[2:]],
            [{**self.rows[0], "utc": float("nan")}, *self.rows[1:]],
            [{**self.rows[0], "delivery_mono_ns": 10_000}, *self.rows[1:]],
        ]
        for index, rows in enumerate(malformed):
            with self.subTest(case=index):
                self.write_timing(rows)
                with self.assertRaises(ValueError):
                    list(replay(self.plan, self.manifest, timing=self.timing))
        self.write_timing(self.rows, {**self.header, "manifest_sha256": "0" * 64})
        with self.assertRaises(ValueError):
            list(replay(self.plan, self.manifest, timing=self.timing))


class RealtimeDeliveryTests(unittest.TestCase):
    """实时会话使用真实引擎、Unix发布端和SQLite，仅以队列提供受控的输入顺序。"""

    def test_stale_delivery_is_missing_without_resetting_identity(self) -> None:
        """交付陈旧不调用检测器，也不清理原生段；后续新鲜帧仍能关联之前的编号。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        start = int(time.time()) - 5
        config = root / "plan.json"
        _publish(config, {"shop": "demo", "gateway": "local", "start": start, "end": start + 30,
                          "channels": [_camera("a")]}, False)
        plan = load_plan(config)
        guard = PlanGuard(config, root, plan)
        detector = Mock(spec=Detector)
        detector.name = "synthetic"
        detector.detect.return_value = [(264., 50., 336., 250., .9)]
        observed: list[tuple[int, str, list[int]]] = []

        def collect(sample: Sample, at: float, segment: str, boxes: list[Box], tracks: list[Track]) -> None:
            """记录真实关联结果，供核对陈旧样本没有进入处理链。"""
            observed.append((sample.seq, segment, [track.local_id for track in tracks]))

        with Store(root / "traffic.sqlite", plan.shop, plan.gateway) as store:
            engine = Engine(plan, store, detector, evidence=collect)
            slot = _Slot(plan.channels["a"], "")
            now = time.time()
            frames = iter(Sample("a", "same", tick + 1, Fraction(tick, 5), utc,
                                 native=True, pixels=bytes(1280 * 720 * 3))
                          for tick, utc in enumerate((now - .4, now - .2, now - 2, now + .2)))

            def arrival(*, timeout: float) -> _Slot | str:
                """每轮只交付一个样本，避免调度抖动影响要检验的交付时钟边界。"""
                frame = next(frames, None)
                if frame is None:
                    return "stop"
                slot.offer(slot.generation, frame)
                return slot

            queue = Mock(spec=SimpleQueue)
            queue.get.side_effect = arrival
            inputs = _Subscriptions(guard, queue)
            with patch("traffic.service.Engine", return_value=engine):
                _session(inputs, store, detector, Event())
            self.assertEqual(detector.detect.call_count, 3)
            self.assertEqual([row[0] for row in observed], [1, 2, 4])
            self.assertEqual(observed[1][2], observed[2][2])
            self.assertEqual(len({row[1] for row in observed}), 1)
            self.assertEqual(engine.streams["a"].metrics["segment_resets"], 0)
            rows = store.rows(plan.start, plan.scheduled_end())
            quality = [value for row in rows if isinstance(value := row["quality"], dict)]
            self.assertEqual(len(quality), len(rows))
            self.assertTrue(any(value.get("late", 0) for value in quality))
            self.assertFalse(any(value.get("clock", 0) for value in quality))
