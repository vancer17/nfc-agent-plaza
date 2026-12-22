"""检测插件的固定输入输出合同。小型 IR 夹具验证真实预处理和后处理。

夹具只在测试临时目录生成，不放入正式模型目录，也不替代实拍精度验收。
依赖已有离线运行时，测试不下载权重、不连接摄像头。
"""

import os
import unittest
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

if find_spec("trackers") is None:
    raise unittest.SkipTest("检测合同由独立客流运行时执行")

import numpy as np

from camera_edge import HEIGHT, WIDTH
from traffic.inference import Box, _Pipeline


def _fixture(root: Path, boxes: list[Box], labels: list[int]) -> Path:
    """生成输出已知的 IR，置信度另依赖输入红通道以检查颜色和归一化。

    :param root: 用例的独立临时目录。
    :param boxes: 网络坐标 xyxy 和预期置信度。
    :param labels: 与候选一一对应的类别编号。
    :returns: 临时 IR 路径，生产 Detector 不接受其指纹。
    """
    import openvino as ov
    from openvino import opset13 as ops

    value = ops.parameter([1, 3, 640, 640], np.float32, name="image")
    red = ops.gather(ops.reshape(value, [-1], False), [320 * 640 + 320], 0)
    factor = ops.reshape(red / ops.constant(255., np.float32), np.asarray([], dtype=np.int64), False)
    data = np.asarray(boxes, dtype=np.float32)
    scores = ops.constant(data[:, 4:5]) * factor
    output = ops.unsqueeze(ops.concat([ops.constant(data[:, :4]), scores], 1), [0])
    categories = ops.constant(np.asarray([labels], dtype=np.int64))
    output.output(0).get_tensor().set_names({"boxes"})
    categories.output(0).get_tensor().set_names({"labels"})
    model = ov.Model([output, categories], [value], "detector_contract")
    metadata = {
        "model_type": "ssd", "labels": "person bicycle car", "iou_threshold": "0.5",
        "nms_execute": "True", "input_dtype": "u8", "resize_type": "fit_to_window_letterbox",
        "pad_value": "114", "reverse_input_channels": "True", "intensity_mode": "scale_to_unit",
        "mean_values": "0.0 0.0 0.0", "scale_values": "0.00392156862745098 0.00392156862745098 0.00392156862745098",
    }
    for key, item in metadata.items():
        model.set_rt_info(item, ["model_info", key])
    path = root / "contract.xml"
    ov.save_model(model, path, compress_to_fp16=False)
    return path


@unittest.skipUnless(os.environ.get("TRAFFIC_TEST_MODELS"), "需真实离线 gvadetect CPU 运行时")
class DetectorContractTests(unittest.TestCase):
    """固定插件验证 RGB、letterbox、置信度、类别与 NMS 的实际合同。"""

    @classmethod
    def setUpClass(cls) -> None:
        """显式装载正式插件版本，不使用模拟器或其他系统插件替代。"""
        import gi

        gi.require_version("Gst", "1.0")
        from gi.repository import Gst

        Gst.init(None)
        factory = Gst.ElementFactory.find("gvadetect")
        if factory is None or factory.get_plugin().get_version() != "2026.3.0":
            raise RuntimeError("检测合同需要正式 gvadetect 2026.3.0")

    def setUp(self) -> None:
        """所有 IR 夹具只在本用例结束时自动删除的目录中存在。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))

    def _infer(self, path: Path, size: tuple[int, int]) -> list[Box]:
        """纯红 BGR 图经正式输入及坐标恢复路径返回当前人体候选。"""
        width, height = size
        pixels = np.zeros((height, width, 3), dtype=np.uint8)
        pixels[:, :, 2] = 255
        pipeline = _Pipeline(path, size, f"contract-{self.id()}")
        try:
            return pipeline.infer(pixels.tobytes())
        finally:
            pipeline.close()

    def test_color_scale_and_letterbox_coordinates(self) -> None:
        """网络收到原强度 RGB；宽高比变化和 BGR 行补齐只作一次坐标还原。"""
        box: Box = (160., 180., 320., 460., .9)
        path = _fixture(self.root, [box], [0])
        for size in ((1920, 1080), (850, 480), (640, 640)):
            with self.subTest(size=size):
                result, = self._infer(path, size)
                width, height = size
                scale = min(640 / width, 640 / height)
                dx, dy = (640 - width * scale) / 2, (640 - height * scale) / 2
                expected = ((box[0] - dx) / scale * WIDTH / width,
                            (box[1] - dy) / scale * HEIGHT / height,
                            (box[2] - dx) / scale * WIDTH / width,
                            (box[3] - dy) / scale * HEIGHT / height)
                for actual, reference in zip(result[:4], expected, strict=True):
                    self.assertAlmostEqual(actual, reference, delta=max(WIDTH / width, HEIGHT / height) + .01)
                self.assertAlmostEqual(result[4], .9, places=5)

    def test_threshold_labels_and_nested_nms(self) -> None:
        """抑制高重叠重复框，保留低 IoU 局部框；类别与0.1阈值不被重复计算。"""
        boxes: list[Box] = [
            (160., 180., 320., 460., .9), (170., 190., 310., 450., .8),
            (180., 220., 250., 300., .7), (400., 200., 500., 400., .09),
            (350., 180., 400., 300., .95), (400., 240., 550., 440., .1),
        ]
        path = _fixture(self.root, boxes, [0, 0, 0, 0, 2, 0])
        results = self._infer(path, (1920, 1080))
        self.assertEqual(len(results), 3)
        np.testing.assert_allclose(sorted(box[4] for box in results), [.1, .7, .9], atol=1e-6)

    def test_cross_class_suppression_precedes_person_filter(self) -> None:
        """记录当前插件跨类抑制边界，避免把筛 person 误认为按类别执行 NMS。"""
        path = _fixture(self.root, [(160., 180., 320., 460., .8), (160., 180., 320., 460., .9)], [0, 2])
        self.assertEqual(self._infer(path, (1920, 1080)), [])
