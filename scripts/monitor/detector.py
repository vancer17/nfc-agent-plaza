"""门店监控的 CPU 行人检测与单机位短时跟踪，仅使用人体框和脚点。"""
import os

import cv2
import numpy as np
import openvino as ov
import supervision as sv
from trackers import ByteTrackTracker

cv2.setNumThreads(1)


class Detector:
    """编译一次 YOLOX-Tiny，各路分别使用独立推理请求。"""

    def __init__(self, model: str):
        self.compiled = ov.Core().compile_model(model, "CPU", {
            "INFERENCE_NUM_THREADS": min(4, len(os.sched_getaffinity(0))),
            "NUM_STREAMS": 1, "ENABLE_CPU_PINNING": False,
        })
        self.size = int(self.compiled.input().shape[-1])
        grids, strides = [], []
        for stride in (8, 16, 32):
            n = self.size // stride
            x, y = np.meshgrid(np.arange(n), np.arange(n))
            grids.append(np.stack((x, y), axis=-1).reshape(-1, 2))
            strides.append(np.full((n*n, 1), stride))
        self.grid = np.vstack(grids).astype(np.float32)
        self.stride = np.vstack(strides).astype(np.float32)

    def detect(self, frame: np.ndarray, request: ov.InferRequest) -> sv.Detections:
        """按导出模型要求左上对齐、填充到正方形，解码 COCO 的 person 类并做非极大值抑制。"""
        height, width = frame.shape[:2]
        scale = self.size / max(height, width)
        w, h = round(width * scale), round(height * scale)
        data = np.full((self.size, self.size, 3), 114, np.uint8)
        data[:h, :w] = cv2.resize(frame, (w, h))
        output = request.infer(data.transpose(2, 0, 1)[None].copy())[0][0]
        scores = output[:, 4] * output[:, 5]
        keep = scores > .1
        centers = (output[keep, :2] + self.grid[keep]) * self.stride[keep] / scale
        sizes = np.exp(output[keep, 2:4]) * self.stride[keep] / scale
        rectangles = np.concatenate((centers - sizes / 2, sizes), axis=1)
        scores = scores[keep]
        indices = np.array(cv2.dnn.NMSBoxes(rectangles.tolist(), scores.tolist(), .1, .45), int).ravel()
        boxes = rectangles[indices]
        boxes[:, 2:] += boxes[:, :2]
        boxes = np.clip(boxes, 0, [width, height, width, height]).astype(np.float32)
        valid = (boxes[:, 2] > boxes[:, 0]) & (boxes[:, 3] > boxes[:, 1])
        return sv.Detections(xyxy=boxes[valid], confidence=scores[indices][valid])


class Tracker:
    """单路跟踪器，连接断开或媒体时间跳变时由调用方重新创建。"""

    def __init__(self):
        self.tracker = ByteTrackTracker(frame_rate=8, track_activation_threshold=.36,
                                        high_conf_det_threshold=.3, minimum_consecutive_frames=2)
        self.traces: dict[int, list] = {}

    def update(self, detections: sv.Detections, seconds: float, width: int, height: int) -> list[dict]:
        """保留确认后的轨迹和短尾迹，输出相对于原图的边界框与底边中点。"""
        result = self.tracker.update(detections, timestamp=seconds)
        people = []
        traces = {}
        for box, track in zip(result.xyxy, result.tracker_id):
            if track < 0:
                continue
            key = int(track)
            left, top, right, bottom = (box / [width, height, width, height]).clip(0, 1).tolist()
            x, y = (left + right) / 2, bottom
            traces[key] = (self.traces.get(key, []) + [[x, y]])[-12:]
            people.append(dict(id=key, x=x, y=y, box=[left, top, right, bottom], trail=traces[key]))
        self.traces = traces
        return people
