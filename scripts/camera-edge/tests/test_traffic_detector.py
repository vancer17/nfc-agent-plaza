"""原画幅检测与计量交界。数值用例验证坐标、隐私和事务边界。

CI 另以公开实拍照片和真实插件验证安装产物。店内录像只在受控环境参加回放。
"""

import argparse
import os
import subprocess
import sys
import unittest
from dataclasses import replace
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import Mock, patch
from xml.etree import ElementTree

if find_spec("trackers") is None:
    raise unittest.SkipTest("需安装客流运行时")

import cv2

from camera_edge import HEIGHT, WIDTH
from tests.test_traffic_monitor import _setup
from tests.test_traffic_pipeline import _camera, _frame, _plan
from traffic import ByteTracker, Detector, LiveAnalysis, Store, subscribed
from traffic.__main__ import _detector, run
from traffic.engine import Engine
from traffic.inference import _box


class DetectorTests(unittest.TestCase):
    """检查坐标契约、单帧唯一性和私有库隔离。"""

    def setUp(self) -> None:
        """所有临时写入均在本用例的私有目录。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))

    def test_reject_unknown_model(self) -> None:
        """拒绝旧模型、截断和链接文件，缺权重不得自动联网。"""
        for name in ("detector.pt", "other.xml", "yolox_s.xml"):
            path = self.root / name
            path.write_bytes(b"invalid")
            with self.assertRaises(ValueError):
                Detector(path)
        path.unlink()
        path.symlink_to(self.root / "other.xml")
        with self.assertRaises(ValueError):
            Detector(path)

    def test_unsupported_capture_size(self) -> None:
        """订阅前拒绝不支持的画幅，避免部分机位在服务启动后永久重连。"""
        for size in ([641, 480], [5120, 2880], [4096, 2304]):
            plan = _plan(_camera("a"), _camera("b", size=size))
            with self.subTest(size=size), patch("traffic.inference.Detector") as model:
                with self.assertRaisesRegex(ValueError, "原画幅尺寸不受支持"):
                    _detector(self.root / "yolox_s.xml", plan)
                model.assert_not_called()

    def test_business_coordinates(self) -> None:
        """在多个宽高比的四角和中心验证一次映射，非法框不得作为空帧。"""
        for w, h in ((848, 480), (1920, 1080), (720, 1280), (850, 480)):
            self.assertEqual(_box((w, h), (0, 0, w, h), .8), (0., 0., WIDTH, HEIGHT, .8))
            for x in (0, w // 2, w - 1):
                for y in (0, h // 2, h - 1):
                    left, top, right, bottom, score = _box((w, h), (x, y, 1, 1), .2)
                    self.assertAlmostEqual(left * w / WIDTH, x)
                    self.assertAlmostEqual(top * h / HEIGHT, y)
                    self.assertAlmostEqual(right * w / WIDTH, x + 1)
                    self.assertAlmostEqual(bottom * h / HEIGHT, y + 1)
                    self.assertEqual(score, .2)
        for rect in ((-1, 0, 8, 8), (1, 0, 848, 480), (2, 3, 0, 20)):
            with self.assertRaises(ValueError):
                _box((848, 480), rect, .1)
        with self.assertRaises(ValueError):
            _box((848, 480), (0, 0, 12, 15), float("nan"))

    def test_source_sampling(self) -> None:
        """只接受相同机位尺寸的原画幅 BGR，拒绝细节和原画幅混用。"""
        channel = _plan(_camera("a")).channels["a"]
        pixels = bytes(1280 * 720 * 3)
        meta: dict[str, object] = {
            "ok": True, "channel_id": "a", "source_id": "cam-a", "epoch": "one", "seq": 1,
            "cursor": "one.1", "width": 1280, "height": 720, "source_width": 1280, "source_height": 720,
            "pixel_format": "bgr24", "length": len(pixels), "fps": 5, "configured_fps": 5,
            "pts": 1200, "time_base": [1, 1000], "observed_utc": "2026-12-20T12:00:00+00:00",
            "recv_mono_ns": 100, "ready_mono_ns": 150,
        }
        sample = subscribed(channel, meta, pixels, 200, native=True)
        self.assertTrue(sample.native)
        self.assertEqual((sample.cursor, float(sample.pts)), ("one.1", 1.2))
        with self.assertRaises(ValueError):
            subscribed(channel, meta, pixels, 200, native=True, detail=True)
        with self.assertRaises(ValueError):
            subscribed(channel, meta, pixels[:-3], 200, native=True)

    def test_native_tracking(self) -> None:
        """弱帧后短时遮挡恢复原号；弱框可核查但不计量，全遮挡没有框。"""
        plan = _plan(_camera("a", exclude=[[[0, 0], [.2, 0], [.2, 1], [0, 1]]]))
        live = LiveAnalysis(plan, home=self.root)
        store = self.enterContext(Store(self.root / "test.sqlite", plan.shop, plan.gateway))
        detector = Mock(spec=Detector)
        pixels = b"\x40" * (1280 * 720 * 3)
        scores = [.93] * 3 + [.4] + [0.] * 3 + [.93] * 2
        detector.detect.side_effect = [[(272., 80., 408., 240., s)] if s else [] for s in scores]
        engine = Engine(plan, store, detector, analysis=live)
        for tick, score in enumerate(scores):
            now = 1_000_000_000 + tick * 200_000_000
            sample = replace(_frame(tick), pixels=pixels, native=True, boxes=None, received=now)
            with patch("time.monotonic_ns", return_value=now):
                live.read("a", "first", True)
                engine.push(sample)
                engine.push(sample)
                current = live.read("a", "first", True)
            assert current is not None
            self.assertEqual(len(current.frame.pixels), WIDTH * HEIGHT * 3)
            self.assertEqual(current.frame.pixels[:3], bytes(3))
            self.assertEqual(current.frame.pixels[-3:], pixels[-3:])
            stream = engine.streams["a"]
            self.assertIs(type(stream.tracker), ByteTracker)
            tracks = stream.meter.observations[-1][1]
            self.assertEqual([t.local_id for t in tracks], [0] if tick and score else [])
            self.assertEqual([t.box for t in tracks], [(272., 80., 408., 240.)] if tracks else [])
            visible = tick in (1, 2, 7, 8)
            self.assertEqual(any(t.visible for t in tracks), visible)
            self.assertEqual([b[4] for b in current.boxes], [1] if tick and score else [])
            assert current.tracking is not None
            expected = [{"id": 1, "evidence": "strong" if visible else "weak"}] if tick and score else []
            self.assertEqual(current.tracking["observations"], expected)
        self.assertEqual(detector.detect.call_count, len(scores))
        self.assertEqual(detector.detect.call_args.kwargs, {"size": (1280, 720)})
        self.assertEqual(detector.detect.call_args.args[0][:3], bytes(3))

    def test_replay_isolation(self) -> None:
        """离线回放不能创建默认库或覆盖已有库，拒绝发生在推理之前。"""
        cfg = _setup(self.root)
        db = self.root / "existing.sqlite"
        db.write_bytes(b"untouched")
        for path in (None, db):
            args = argparse.Namespace(command="replay", config=cfg, db=path)
            with patch("pathlib.Path.home", return_value=self.root), self.assertRaisesRegex(ValueError, "独立"):
                run(args)
        self.assertFalse((self.root / ".local").exists())
        self.assertEqual(db.read_bytes(), b"untouched")

    @unittest.skipUnless(os.environ.get("TRAFFIC_TEST_MODELS"), "需离线工件与公开实拍样图")
    def test_actual_cpu_plugin(self) -> None:
        """真实插件跨画幅复用，含三字节像素行需要补齐的宽度。关闭后拒绝再送帧。"""
        root = Path(os.environ["TRAFFIC_TEST_MODELS"])
        image = cv2.imread(str(root / "sample.png"))
        if image is None:
            self.fail("未读取公开验收照片")
        sizes = [(848, 480), (850, 480), (1280, 720)]
        first = cv2.resize(image, sizes[0]).tobytes()
        with Detector(root / "yolox_s.xml", sizes=sizes) as detector:
            first_boxes = detector.detect(first, size=sizes[0])
            self.assertGreaterEqual(sum(b[4] >= .5 for b in first_boxes), 2)
            for size in sizes[1:]:
                result = detector.detect(cv2.resize(image, size).tobytes(), size=size)
                self.assertGreaterEqual(sum(b[4] >= .5 for b in result), 2)
                for a, b, c, d, score in result:
                    self.assertTrue(0 <= a < c <= WIDTH and 0 <= b < d <= HEIGHT and .1 <= score <= 1)
            self.assertEqual(detector.detect(first, size=sizes[0]), first_boxes)
            with self.assertRaises(ValueError):
                detector.detect(first[:-1], size=sizes[0])
        with self.assertRaisesRegex(RuntimeError, "关闭"):
            detector.detect(first, size=sizes[0])

    @unittest.skipUnless(os.environ.get("TRAFFIC_TEST_MODELS"), "需固定浮点权重与原生 CPU 插件")
    def test_float_artifact_has_no_quantization_warning(self) -> None:
        """核验官方浮点图及新进程真实加载，不靠修改量化元数据隐藏版本告警。"""
        model = Path(os.environ["TRAFFIC_TEST_MODELS"]) / "yolox_s.xml"
        graph = ElementTree.parse(model)
        self.assertFalse(any(layer.get("type") == "FakeQuantize" for layer in graph.iter("layer")))
        self.assertIsNone(graph.find("./rt_info/nncf/quantization"))
        parameter = graph.find("./layers/layer/data")
        self.assertIsNotNone(parameter)
        assert parameter is not None
        self.assertEqual(parameter.get("shape"), "?,3,640,640")
        script = (
            "from pathlib import Path; import sys; from traffic import Detector\n"
            "with Detector(Path(sys.argv[1]), sizes=[(1280,720)]) as detector:\n"
            "    assert detector.detect(bytes(1280*720*3), size=(1280,720)) == []\n"
        )
        checked = subprocess.run([sys.executable, "-B", "-c", script, str(model)],
                                 capture_output=True, text=True, timeout=30, check=False)
        self.assertEqual(checked.returncode, 0, checked.stderr)
        self.assertNotIn("Model quantization runtime", checked.stderr)

    @unittest.skipUnless(os.environ.get("TRAFFIC_TEST_MODELS"), "需离线工件")
    def test_bad_weight_pair(self) -> None:
        """文件同名同长但内容变化时，在加载插件前拒绝该组合。"""
        root = Path(os.environ["TRAFFIC_TEST_MODELS"])
        xml = self.root / "yolox_s.xml"
        xml.write_bytes((root / xml.name).read_bytes())
        with self.assertRaises(FileNotFoundError):
            Detector(xml)
        weights = bytearray((root / "yolox_s.bin").read_bytes())
        weights[-1] ^= 1
        xml.with_suffix(".bin").write_bytes(weights)
        with self.assertRaisesRegex(ValueError, "摘要"):
            Detector(xml)
