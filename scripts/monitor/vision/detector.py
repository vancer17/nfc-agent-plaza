"""门店视觉服务共用的 YOLOX CPU 检测器。只接收解码帧，媒体预览无需加载模型。"""

import os
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import TYPE_CHECKING
from urllib.request import urlopen

from .contracts import HEIGHT, LOW, WIDTH, Box

if TYPE_CHECKING:
    from av import VideoFrame

# Megvii YOLOX 官方 0.1.1rc0 模型，固定内容与解码方法。
_BASE = "https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/"
_DIGESTS = {
    "nano": "c789161ed43c8269fcd4e67c67eeeb4e80c622da2eb296a20bc6007bd18a0b7d",
    "tiny": "427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7",
}
_MAX_BYTES = 24_000_000  # 两个受支持权重均小于此上限。
_SIZE = 416  # 官方 Nano 与 Tiny 模型的输入边长。


def _digest(path: Path) -> str:
    """读取受限长度的本地模型并计算摘要，拒绝超大或不完整的文件。"""
    with path.open("rb") as source:
        data = source.read(_MAX_BYTES + 1)
    if len(data) > _MAX_BYTES:
        raise ValueError("YOLOX 模型文件过大")
    return sha256(data).hexdigest()


def ensure_model(name: str, folder: Path, download: bool) -> Path:
    """只在显式允许时准备指定的公开权重，校验成功后才替换临时文件。"""
    if name not in _DIGESTS:
        raise ValueError("模型仅支持 nano 或 tiny")
    path = folder / f"yolox_{name}.onnx"
    if path.is_file():
        if _digest(path) != _DIGESTS[name]:
            raise ValueError(f"{path.name} 模型校验失败")
        return path
    if not download:
        raise FileNotFoundError(f"缺少 {path.name}，请先下载对应模型")
    with urlopen(_BASE + path.name, timeout=90) as response:
        data = response.read(_MAX_BYTES + 1)
    if sha256(data).hexdigest() != _DIGESTS[name]:
        raise ValueError("下载的 YOLOX 权重校验失败")
    folder.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(dir=folder, delete=False) as target:
        temp = Path(target.name)
    try:
        temp.write_bytes(data)
        os.replace(temp, path)
    finally:
        temp.unlink(missing_ok=True)
    return path


class Detector:
    """单请求串行推理，多路共用一份权重及 CPU 推理线程池。"""

    def __init__(self, path: Path, threads: int) -> None:
        """固定 CPU 推理预算，预计算 YOLOX 三个尺度的输出网格。"""
        if _digest(path) not in _DIGESTS.values() or not 1 <= threads <= 64:
            raise ValueError("YOLOX 权重或推理线程数不合法")

        import cv2
        import numpy as np
        from openvino import Core

        cv2.setNumThreads(1)
        model = Core().compile_model(
            str(path),
            "CPU",
            {
                "INFERENCE_NUM_THREADS": threads,
                "NUM_STREAMS": "1",
                "ENABLE_CPU_PINNING": False,
                "INFERENCE_PRECISION_HINT": "f32",
            },
        )
        self.request = model.create_infer_request()
        sizes = (8, 16, 32)
        self.grid = np.concatenate(
            [
                np.indices((_SIZE // s, _SIZE // s), dtype=np.float32)[::-1]
                .reshape(2, -1)
                .T
                for s in sizes
            ]
        )
        self.stride = np.concatenate(
            [np.full(((_SIZE // s) ** 2, 1), s, dtype=np.float32) for s in sizes]
        )

    def detect(self, frame: "VideoFrame") -> list[Box]:
        """解码为中间画幅，等比缩放补边，筛选行人并将去重后的框还原到中间画幅。"""
        import cv2
        import numpy as np

        image = frame.reformat(
            width=WIDTH,
            height=HEIGHT,
            format="bgr24",
            interpolation="BILINEAR",
            threads=1,
        ).to_ndarray()
        ratio = _SIZE / WIDTH
        padded = np.full((_SIZE, _SIZE, 3), 114, np.uint8)
        padded[: int(HEIGHT * ratio)] = cv2.resize(image, (_SIZE, int(HEIGHT * ratio)))
        tensor = padded.transpose(2, 0, 1)[None].astype(np.float32)
        raw = self.request.infer([tensor])[0][0]
        scores = raw[:, 4] * raw[:, 5]  # 目标存在概率乘以 person 类概率。
        if not np.isfinite(scores).all():
            raise ValueError("行人检测分数异常")
        keep = scores >= LOW
        if not keep.any():
            return []
        stride = self.stride[keep] / ratio
        center = (raw[keep, :2] + self.grid[keep]) * stride
        size = np.exp(raw[keep, 2:4]) * stride
        corner = center - size / 2
        scores = scores[keep]
        if not np.isfinite(corner).all() or not np.isfinite(size).all():
            raise ValueError("行人检测坐标异常")
        indices = cv2.dnn.NMSBoxes(
            np.hstack([corner, size]).tolist(), scores.tolist(), LOW, 0.45
        )
        boxes: list[Box] = []
        for i in np.asarray(indices, dtype=int).reshape(-1):
            left, top = np.maximum(0, corner[i])
            right, bottom = np.minimum((WIDTH, HEIGHT), corner[i] + size[i])
            if left < right and top < bottom:
                boxes.append(
                    (
                        float(left),
                        float(top),
                        float(right),
                        float(bottom),
                        float(scores[i]),
                    )
                )
        return boxes
