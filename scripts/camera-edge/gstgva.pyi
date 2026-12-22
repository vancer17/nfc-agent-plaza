"""Intel DL Streamer 2026.3.0 的 gstgva 无类型声明。这里仅列出客流读取的公开元数据。"""

from collections.abc import Iterator

from gi.repository import Gst

class RegionOfInterest:
    """插件已映射回原始画幅的检测区域。"""

    def rect(self) -> tuple[int, int, int, int]:
        """读取未缩放的区域。

        :returns: 原图左上角、宽与高。
        """
    def confidence(self) -> float:
        """读取检测置信度。

        :returns: 模型对当前类别给出的分数。
        """
    def label(self) -> str:
        """读取分类结果。

        :returns: 模型清单中的类别名。
        """

class VideoFrame:
    """由 GStreamer 样本取得的只读视频帧。"""

    def __init__(self, buffer: Gst.Buffer, *, caps: Gst.Caps) -> None:
        """绑定同一样本的缓冲与格式。

        :param buffer: 含推理元数据的视频缓冲。
        :param caps: 该样本协商得到的媒体格式。
        """
    def regions(self) -> Iterator[RegionOfInterest]:
        """遍历本帧检测结果。

        :returns: 带模型类别和分数的区域迭代器。
        """
