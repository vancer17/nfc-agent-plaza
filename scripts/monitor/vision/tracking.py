"""单镜跟踪器，时间由解码器提供，临时编号不写入数据库。"""

from math import isfinite

from .contracts import HEIGHT, HIGH, LOW, WIDTH, Box, Track


class Tracker:
    """使用强候选建轨，弱候选仅帮助短遮挡后的轨迹关联。"""

    def __init__(self, fps: int, *, lost_track_buffer: int = 18) -> None:
        """按实际分析频率初始化 ByteTrack，丢失容忍按 30 FPS 参考时钟设置，默认 0.6 秒。"""
        from trackers import ByteTrackTracker

        self._tracker = ByteTrackTracker(
            frame_rate=fps,
            lost_track_buffer=lost_track_buffer,
            track_activation_threshold=HIGH,
            high_conf_det_threshold=HIGH,
            minimum_consecutive_frames=2,
        )

    def update(self, at: float, boxes: list[Box]) -> list[Track]:
        """按真实源秒数更新轨迹，只输出已确认轨迹的当帧实测，不生成补帧框。"""
        import numpy as np
        from supervision import Detections

        if any(
            not all(isfinite(v) for v in box)
            or not (
                0 <= box[0] < box[2] <= WIDTH
                and 0 <= box[1] < box[3] <= HEIGHT
                and 0 <= box[4] <= 1
            )
            for box in boxes
        ):
            raise ValueError("检测框超出业务画幅或分数无效")
        data = np.asarray(
            [box for box in boxes if box[4] >= LOW], dtype=np.float32
        ).reshape(-1, 5)
        detections = Detections(
            xyxy=data[:, :4],
            confidence=data[:, 4],
            class_id=np.ones(len(data), dtype=int),
        )
        result = self._tracker.update(detections, timestamp=at)
        if not len(result):
            return []
        if result.tracker_id is None or result.confidence is None:
            raise ValueError("缺少跟踪编号或实测分数")
        return [
            Track(
                int(key) + 1,
                (
                    float(x) / WIDTH,
                    float(y) / HEIGHT,
                    float(r) / WIDTH,
                    float(b) / HEIGHT,
                ),
                float(score),
            )
            for key, (x, y, r, b), score in zip(
                result.tracker_id, result.xyxy, result.confidence, strict=True
            )
            if key >= 0
        ]
