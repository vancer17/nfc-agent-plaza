"""门店跨镜试验的可选人体外观提取。只读取已获准的分析帧，不写图像或特征库。"""

from collections.abc import Sequence
from hashlib import sha384
from pathlib import Path

import numpy as np
from openvino import Core, Layout, Type, preprocess

from .types import Track

# Open Model Zoo 的 person-reidentification-retail-0288 FP32 官方文件指纹。
_XML = "25082c8e783ad358396039d6c3969f9d862512de0cd3dd87b23c2e5790fabc64e288336e5d42369fcc4c347be15c19f2"
_BIN = "ffc5956253b60f9fac52189976a2ceba2b69288715b35caeff05238840b6e87dcc314d777b612c54d55d976988d6b9d9"


def _verified(path: Path, digest: str) -> bytes:
    """读取并校验本地模型；交给推理引擎的就是这些已校验的字节。"""
    with path.open("rb") as stream:
        data = stream.read(1_000_000)
    if sha384(data).hexdigest() != digest:
        raise ValueError("0288 外观模型摘要不匹配")
    return data


def _occluded(target: Track, tracks: Sequence[Track]) -> bool:
    """剔除与他人框重叠超过自身四分之一的观测，减少混入邻近目标的可能。"""
    x1, y1, x2, y2 = target.box
    for other in tracks:
        if other.local_id != target.local_id:
            lft, top, right, bottom = other.box
            width = max(0., min(x2, right) - max(x1, lft))
            height = max(0., min(y2, bottom) - max(y1, top))
            if 4 * width * height > (x2 - x1) * (y2 - y1):
                return True
    return False


class RetailEncoder:
    """单请求双线程的 0288 CPU 推理器，由已启用外观分析的门店独占。"""

    def __init__(self, xml: Path) -> None:
        """加载本地固定 FP32 权重，不从网络下载或缓存模型。"""
        core = Core()
        model = core.read_model(model=_verified(xml, _XML), weights=_verified(xml.with_suffix(".bin"), _BIN))
        # 以可变尺寸 NHWC 原色裁剪作为输入，模型内完成到固定 NCHW 的转换和线性缩放。
        inputs = preprocess.PrePostProcessor(model)
        inputs.input().tensor().set_layout(Layout("NHWC")).set_spatial_dynamic_shape().set_element_type(Type.u8)
        inputs.input().model().set_layout(Layout("NCHW"))
        inputs.input().preprocess().convert_element_type(Type.f32).resize(preprocess.ResizeAlgorithm.RESIZE_LINEAR)
        compiled = core.compile_model(inputs.build(), "CPU", {
            "INFERENCE_NUM_THREADS": 2, "NUM_STREAMS": "1", "ENABLE_CPU_PINNING": False,
            "INFERENCE_PRECISION_HINT": "f32",
        })
        self._request = compiled.create_infer_request()

    def encode(self, frame: bytes, target: Track, tracks: Sequence[Track]) -> tuple[float, ...] | None:
        """验证画幅、完整度与明暗后，裁剪 BGR 人体框，返回单位向量或缺测。"""
        x1, y1, x2, y2 = map(int, target.box)
        if (len(frame) != 544 * 320 * 3 or target.score < .6
                or not (0 < x1 < x2 < 544 and 0 < y1 < y2 < 320)
                or x2 - x1 < 32 or y2 - y1 < 80 or y2 - y1 < x2 - x1
                or _occluded(target, tracks)):
            return None
        crop = np.frombuffer(frame, dtype=np.uint8).reshape(320, 544, 3)[y1:y2, x1:x2]
        if not 24 < crop.mean() < 235 or crop.std() < 8:
            return None
        try:
            output = self._request.infer([crop[None]])[0]
            vector = np.asarray(output).reshape(256)
            norm = float(np.linalg.norm(vector))
            if np.isfinite(norm) and norm > 0:
                return tuple(float(v) for v in vector / norm)
            return None
        finally:
            self._request.get_input_tensor().data.fill(0)
            self._request.get_output_tensor().data.fill(0)
