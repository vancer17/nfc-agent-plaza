"""单镜客流跟踪。每个连续采集段独占一个原生 ByteTrack 实例。

只消费已映射到业务画幅的实测框，低分关联与失踪生命周期交给上游库。
同段短时缺测不伪造空观测；真正切代由引擎释放实例。只返回当帧实测框。
"""

from collections.abc import Sequence
from math import ceil, isfinite

import numpy as np
from supervision import Detections
from trackers import ByteTrackTracker

from .config import Channel
from .geometry import contains
from .inference import Box
from .types import HIGH_CONFIDENCE, LOW_CONFIDENCE, Track, foot


class ByteTracker:
    """由源时间驱动的单机位关联，库内预测不作为业务观测输出。"""

    def __init__(self, channel: Channel) -> None:
        """按机位采样率启动轨迹，以真实源秒数限制丢失记忆。

        :param channel: 已核准采样率和隐私排除区的机位。
        """
        self._exclude = channel.exclude
        self._position_regions = channel.position_regions
        self._last: float | None = None
        self._tracker = ByteTrackTracker(
            frame_rate=channel.fps,
            lost_track_buffer=ceil(channel.track_memory_seconds * 30),
            track_activation_threshold=HIGH_CONFIDENCE,
            high_conf_det_threshold=HIGH_CONFIDENCE,
            minimum_consecutive_frames=2,
        )
        # 2.7.1 的公开秒预算用于时间戳模式；帧数构造参数不能精确表示任意小数秒。
        # 库在预测后、关联前按该预算淘汰，避免大缺口先匹配再复活旧编号。
        self._tracker.maximum_time_without_update = channel.track_memory_seconds

    def update(self, elapsed: float, boxes: Sequence[Box]) -> list[Track]:
        """推进一次成功检测，包括没有候选的空帧。屏蔽区内的足点不参与关联。

        :param elapsed: 本段相对首帧的源 PTS 秒数。
        :param boxes: 已按业务画幅校验的当帧人体候选。
        :returns: 已确认编号和原始实测框，含仅供关联的弱观测。
        :raises ValueError: 上游未交付完整结果或同一帧重复分配编号。
        """
        if not isfinite(elapsed) or elapsed < 0 or self._last is not None and elapsed <= self._last:
            raise ValueError("跟踪源时间须严格递增")
        keep = [index for index, box in enumerate(boxes) if box[4] >= LOW_CONFIDENCE
                and not any(contains(polygon, foot(box[:4])) for polygon in self._exclude)]
        data = np.asarray([boxes[index] for index in keep], dtype=np.float32).reshape(-1, 5)
        detections = Detections(xyxy=data[:, :4], confidence=data[:, 4],
                                class_id=np.ones(len(data), dtype=np.int32),
                                data={"candidate_index": np.asarray(keep, dtype=np.int32)})
        result = self._tracker.update(detections, timestamp=elapsed)
        self._last = elapsed
        if not len(result):
            return []
        if result.tracker_id is None or result.confidence is None:
            raise ValueError("未取得跟踪结果")
        indices = result.data.get("candidate_index")
        # 核查侧带不能决定正式人数资格；若库未保留索引，仅独立核查拒绝缺证输出。
        candidate_indices: list[int | None] = [None] * len(result)
        if (isinstance(indices, np.ndarray) and indices.shape == (len(result),)
                and np.issubdtype(indices.dtype, np.integer) and np.all((indices >= 0) & (indices < len(boxes)))):
            candidate_indices = [int(index) for index in indices]
        tracks = [Track(int(key), (float(a), float(b), float(c), float(d)), float(score),
                        position_valid=any(contains(region, foot((float(a), float(b), float(c), float(d))))
                                           for region in self._position_regions), observed_at=elapsed,
                        candidate_index=index)
                  for key, (a, b, c, d), score, index in zip(
                      result.tracker_id, result.xyxy, result.confidence, candidate_indices, strict=True)
                  if key >= 0]
        if len({track.local_id for track in tracks}) != len(tracks):
            raise ValueError("同帧重复轨迹")
        return tracks
