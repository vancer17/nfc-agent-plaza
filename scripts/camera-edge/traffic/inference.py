"""CPU 人体检测和每路独立的 ByteTrack。两次关联使用同一批含低分框的检测结果。"""

from collections.abc import Sequence
from hashlib import sha384
from pathlib import Path
from typing import TYPE_CHECKING

import cv2
import numpy as np

from camera_edge.decoder import HEIGHT, WIDTH

from .config import Channel
from .geometry import contains
from .types import Track

if TYPE_CHECKING:
    from supervision import Detections
    from trackers import ByteTrackTracker

# Open Model Zoo 2023.0，person-detection-retail-0013 FP32。
_XML = "6a937c6068cf9b5f133e86739971267c4037990dcd39a70631777bf9252481b4ed9d6c2f60edb63436a9833fc8e6a142"
_BIN = "9e0fb51e3b9064657b14ddd8c190f7088fd561a184acd38ba7a7d4c491879e56a5a6d4619810cbbaef36a9653810486a"
type Box = tuple[float, float, float, float, float]  # 分析图中的 xyxy 及人体置信度。


def mask(channel: Channel, pixels: bytes) -> bytes:
    """在检测、外观提取和预览前遮蔽排除区，重叠多边形取并集。"""
    if len(pixels) != HEIGHT * WIDTH * 3:
        raise ValueError("BGR24 画幅无效")
    if not channel.exclude:
        return pixels
    image = np.frombuffer(pixels, np.uint8).reshape(HEIGHT, WIDTH, 3).copy()
    for polygon in channel.exclude:
        points = np.rint(np.array(polygon) * (WIDTH, HEIGHT)).astype(np.int32)
        cv2.fillPoly(image, [points], (0, 0, 0))
    return bytes(image)


def _verified(path: Path, expected: str) -> bytes:
    """只将已验证的本地固定版本模型数据交给推理引擎。"""
    with path.open("rb") as source:
        data = source.read(4_000_000)
    if sha384(data).hexdigest() != expected:
        raise ValueError("0013 检测模型校验失败")
    return data


def _tracking_types() -> tuple[type["ByteTrackTracker"], type["Detections"]]:
    """在检测器启动或离线跟踪时核验两个依赖的入口，纯预览和遮挡无需加载跟踪库。"""
    from supervision import Detections
    from trackers import ByteTrackTracker

    return ByteTrackTracker, Detections


class Detector:
    """单请求、双线程的人体检测器，串行服务全部通道。"""

    def __init__(self, xml: Path) -> None:
        """固定模型权重、输入格式和推理设备，禁止自动下载与设备迁移。"""
        from openvino import Core

        _tracking_types()
        cv2.setNumThreads(1)
        core = Core()
        model = core.read_model(model=_verified(xml, _XML), weights=_verified(xml.with_suffix(".bin"), _BIN))
        compiled = core.compile_model(model, "CPU", {
            "INFERENCE_NUM_THREADS": 2, "NUM_STREAMS": "1", "ENABLE_CPU_PINNING": False,
            "INFERENCE_PRECISION_HINT": "f32",
        })
        if list(compiled.input(0).shape) != [1, 3, HEIGHT, WIDTH]:
            raise ValueError("检测模型输入不匹配")
        self._request = compiled.create_infer_request()

    def detect(self, pixels: bytes) -> list[Box]:
        """读取紧凑 BGR24 字节，保留可供二次关联的低分框。无效模型输出视为推理失败。"""
        image = np.frombuffer(pixels, np.uint8).reshape(HEIGHT, WIDTH, 3)
        try:
            raw = self._request.infer([image.transpose(2, 0, 1)[None].astype(np.float32)])[0].reshape(-1, 7)
            if not np.isfinite(raw).all():
                raise ValueError("检测结果中存在无效值")
            boxes = []
            for index, label, score, x1, y1, x2, y2 in raw.tolist():
                if index < 0:
                    break
                if label != 1 or score < .1:
                    continue
                left, top = max(0., x1 * WIDTH), max(0., y1 * HEIGHT)
                right, bottom = min(float(WIDTH), x2 * WIDTH), min(float(HEIGHT), y2 * HEIGHT)
                if left < right and top < bottom:
                    boxes.append((left, top, right, bottom, score))
            return boxes
        finally:
            self._request.get_input_tensor().data.fill(0)
            self._request.get_output_tensor().data.fill(0)


class Tracker:
    """每路、每个有效时间段单独维护跟踪实例，底边落入遮蔽区的框不提交。"""

    def __init__(self, channel: Channel) -> None:
        """丢失容忍按上游 30 fps 参考时钟设为 0.6 秒，按实际 PTS 运行。"""
        self.channel = channel
        tracker, self._detections = _tracking_types()
        self._tracker = tracker(frame_rate=channel.fps, lost_track_buffer=18,
                                track_activation_threshold=.5, high_conf_det_threshold=.5,
                                minimum_consecutive_frames=2)

    def update(self, elapsed: float, boxes: Sequence[Box]) -> list[Track]:
        """只在真实推理成功时推进跟踪，负编号表示轨迹尚未确认。"""
        keep = []
        for box in boxes:
            foot = ((box[0] + box[2]) / (2 * WIDTH), box[3] / HEIGHT)
            if box[4] >= .1 and not any(contains(p, foot) for p in self.channel.exclude):
                keep.append(box)
        data = np.asarray(keep, dtype=np.float32).reshape(-1, 5)
        detections = self._detections(xyxy=data[:, :4], confidence=data[:, 4],
                                      class_id=np.ones(len(data), dtype=np.int32))
        result = self._tracker.update(detections, timestamp=elapsed)
        if not len(result):
            return []
        if result.tracker_id is None or result.confidence is None:
            raise ValueError("未取得跟踪结果")
        return [Track(int(key), (float(a), float(b), float(c), float(d)), float(score))
                for key, (a, b, c, d), score in zip(result.tracker_id, result.xyxy, result.confidence, strict=True)
                if key >= 0]
