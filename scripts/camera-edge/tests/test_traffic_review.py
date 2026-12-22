"""隔离核查通过同一引擎及发布器导出，合成像素仅验证协议而不评估识别精度。"""

import base64
import json
import unittest
from contextlib import closing
from dataclasses import replace
from hashlib import sha256
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("高清核查由独立客流运行时执行，采集环境不安装推理依赖")

import cv2
import numpy as np

from tests.test_traffic_pipeline import _camera, _frame, _plan
from traffic.inference import Detector
from traffic.review import export_review, frozen_frames


class ReviewTest(unittest.TestCase):
    """核查包必须包含真实的候选编号、强弱状态及独立事件账本。"""

    def test_same_engine_weak_observation_and_private_ledger(self) -> None:
        """首次确认、弱观测、空帧、同号恢复走实际 ByteTrack，不由导出器续号。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a", position_regions=[]), duration=2)
        pixels = bytes(544 * 320 * 3)
        frames = [replace(_frame(tick, 200), pixels=pixels,
                          boxes=() if score == 0 else ((164., 50., 236., 250., score),))
                  for tick, score in enumerate((.9, .9, .3, 0., .9))]
        path = export_review(plan, frames, root / "candidate")
        data = json.loads(path.read_text())
        self.assertEqual(data["schema"], "tracking-review-v3")
        self.assertEqual(len(data["frames"]), 5)
        strong, weak, missing, restored = data["frames"][1:]
        self.assertEqual(strong["tracking"]["observations"][0]["evidence"], "strong")
        self.assertEqual(weak["tracking"]["observations"][0]["evidence"], "weak")
        self.assertEqual(weak["boxes"][0][4], restored["boxes"][0][4])
        self.assertEqual(missing["boxes"], [])
        self.assertEqual(missing["status"], "observed")
        self.assertEqual(strong["tracking"]["segment"], restored["tracking"]["segment"])
        self.assertEqual(strong["trace"]["tracks"][0]["candidate"], 0)
        self.assertAlmostEqual(weak["trace"]["candidates"][0][4], .3)
        self.assertEqual(missing["trace"]["candidates"], [])
        self.assertEqual(missing["trace"]["tracks"], [])
        for event in data["events"]:
            support = data["frames"][event["evidence"]["frame"]]
            self.assertEqual(support["trace"]["businessAt"], event["evidence"]["observedAt"])
            self.assertIn(event["evidence"]["trackId"], [track["id"] for track in support["trace"]["tracks"]])
        self.assertFalse(data["channels"]["a"]["positionVerified"])
        self.assertEqual(data["channels"]["a"]["sourceSize"], [1280, 720])
        self.assertEqual(strong["imageSize"], [544, 320])
        self.assertEqual(path.stat().st_mode & 0o777, 0o600)
        self.assertTrue((path.parent / "review.sqlite").is_file())
        before = path.read_bytes()
        with self.assertRaises(FileExistsError):
            export_review(plan, frames, path.parent)
        self.assertEqual(path.read_bytes(), before)

    def test_fixed_warmup_and_business_database_excludes_identity(self) -> None:
        """固定预热保留同一跟踪器，支持帧证据只存在核查包而不进入匿名桶正文。"""
        import sqlite3

        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a"), duration=2)
        frames = [replace(_frame(tick, 200), pixels=bytes(544 * 320 * 3)) for tick in range(10)]
        path = export_review(plan, frames, root / "warmup", review_start=plan.start + 1)
        data = json.loads(path.read_text())
        self.assertEqual(data["window"]["reviewStart"], plan.start + 1)
        self.assertEqual(data["frames"][1]["trace"]["tracks"][0]["id"],
                         data["frames"][5]["trace"]["tracks"][0]["id"])
        with closing(sqlite3.connect(path.parent / "review.sqlite")) as db:
            bodies = [json.loads(row[0]) for row in db.execute("SELECT body FROM buckets")]
        for body in bodies:
            self.assertFalse({"evidence", "trackId", "candidate", "candidates", "tracks"}.intersection(body))
        with self.assertRaisesRegex(ValueError, "核查窗口"):
            export_review(plan, frames, root / "invalid", review_start=plan.scheduled_end())

    def test_rejects_missing_pixels_and_empty_export(self) -> None:
        """无法核对的候选不能生成貌似完整的人工核查包。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a"), duration=2)
        with self.assertRaises(ValueError):
            export_review(plan, [_frame(0, 200)], root / "no-image")
        self.assertFalse((root / "no-image/review.json").exists())
        with self.assertRaises(ValueError):
            export_review(plan, [], root / "empty")

    def test_slow_offline_inference_does_not_create_false_gaps(self) -> None:
        """离线每帧计算超过短租约仍保留同帧结果，不能把耗时伪装成漏检。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a"), duration=2)
        detector = Mock(spec=Detector)
        clock = [10_000_000_000]

        def detect(*args: object, **kwargs: object) -> list[tuple[float, float, float, float, float]]:
            """虚拟耗时不阻塞测试，也不读取任何模型或摄像头。"""
            clock[0] += 2_000_000_000
            return [(164., 50., 236., 250., .9)]

        detector.detect.side_effect = detect
        frames = [replace(_frame(tick), boxes=None, native=True, pixels=bytes(1280 * 720 * 3)) for tick in range(3)]
        with patch("time.monotonic_ns", side_effect=lambda: clock[0]):
            path = export_review(plan, frames, root / "slow", detector=detector, mode="inference")
        data = json.loads(path.read_text())
        self.assertEqual([row["status"] for row in data["frames"]], ["observed"] * 3)
        self.assertEqual(data["frames"][1]["tracking"]["observations"], [{"id": 1, "evidence": "strong"}])

    def test_size_limit_includes_metadata_and_business_ledger(self) -> None:
        """完整JSON达到浏览器上限时拒绝写出，不仅累计图像负载。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a"), duration=2)
        frames = [replace(_frame(0, 200), pixels=bytes(544 * 320 * 3))]
        complete = export_review(plan, frames, root / "complete")
        with patch("traffic.review._LIMIT", complete.stat().st_size - 1), self.assertRaises(ValueError):
            export_review(plan, frames, root / "oversized")
        self.assertFalse((root / "oversized/review.json").exists())

    def test_hd_frozen_input_retains_source_pixels_and_privacy(self) -> None:
        """高清冻结候选走同一引擎，核查保留1920×1080遮挡原图而非预览缩略图。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a", size=[1920, 1080],
                             exclude=[[[0, 0], [.25, 0], [.25, 1], [0, 1]]]), duration=2)
        frames = [replace(_frame(tick, 300), native=True, pixels=b"\xff" * (1920 * 1080 * 3)) for tick in range(3)]
        path = export_review(plan, frames, root / "hd")
        data = json.loads(path.read_text())
        frame = data["frames"][1]
        self.assertEqual(data["channels"]["a"]["sourceSize"], [1920, 1080])
        self.assertEqual(frame["imageSize"], [1920, 1080])
        self.assertEqual(frame["tracking"]["source"], {"num": "1", "den": 5})
        self.assertEqual(len(frame["boxes"]), 1)
        pixels = cv2.imdecode(np.frombuffer(base64.b64decode(frame["image"].split(",", 1)[1]), np.uint8), cv2.IMREAD_COLOR)
        assert pixels is not None
        self.assertEqual(pixels.shape, (1080, 1920, 3))
        self.assertEqual(int(pixels[100, 100].max()), 0)
        self.assertEqual(int(pixels[100, 1200].min()), 255)

    def test_rejects_wrong_source_dimensions(self) -> None:
        """错误画幅不静默缩放，防止高清标定套到不同源图。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a", size=[1920, 1080]), duration=2)
        wrong = replace(_frame(0, 200), native=True, pixels=bytes(1280 * 720 * 3))
        with self.assertRaisesRegex(ValueError, "声明画幅"):
            export_review(plan, [wrong], root / "wrong")

    def test_frozen_alignment_retains_hd_frame(self) -> None:
        """冻结候选校验源PTS时保留原图，错帧记录不得用近邻图冒充。"""
        root = Path(self.enterContext(TemporaryDirectory()))
        plan = _plan(_camera("a", size=[1920, 1080]), duration=2)
        manifest = root / "manifest.json"
        manifest.write_text("{}")
        header = {"schema": "tracking-candidates-v1", "manifest_sha256": sha256(manifest.read_bytes()).hexdigest(),
                  "coordinate_size": [544, 320]}
        sample = replace(_frame(1, 200), native=True, pixels=bytes(1920 * 1080 * 3))
        row = {"channel": "a", "epoch": "first", "seq": 2, "pts": [1, 5], "boxes": sample.boxes}
        frozen = root / "frozen.jsonl"
        frozen.write_text(json.dumps(header) + "\n" + json.dumps(row) + "\n")
        with patch("traffic.review.replay", return_value=iter([sample])):
            result, = frozen_frames(plan, manifest, frozen)
        self.assertTrue(result.native)
        self.assertEqual(result.pixels, sample.pixels)
        self.assertEqual(result.boxes, sample.boxes)
        row["seq"] = 3
        frozen.write_text(json.dumps(header) + "\n" + json.dumps(row) + "\n")
        with patch("traffic.review.replay", return_value=iter([sample])), self.assertRaisesRegex(ValueError, "源帧"):
            list(frozen_frames(plan, manifest, frozen))


if __name__ == "__main__":
    unittest.main()
