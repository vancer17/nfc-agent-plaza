"""客流检测的输入边界。原画幅先遮挡，全店共享一个 DL Streamer CPU 模型。

只在启动检测器时装载 GStreamer。预览、标定和读取历史统计不依赖推理插件。
模型负责缩放、填充、解码和非极大值抑制。输出只做一次业务坐标映射。
"""

from __future__ import annotations

from collections.abc import Iterable
from hashlib import file_digest
from pathlib import Path
from queue import Empty, SimpleQueue
from stat import S_ISREG
from types import TracebackType
from typing import TYPE_CHECKING, Self

import cv2
import numpy as np

from camera_edge import DETAIL_SIZE, HEIGHT, WIDTH

from .config import Channel
from .types import LOW_CONFIDENCE

if TYPE_CHECKING:
    from gi.repository import Gst

# 官方 FP16 工件；来源提交与准备脚本相同，不能用重写旧量化元数据替代。
_FILES = {
    "yolox_s.xml": (443762, "71d3e0f2fa81e58e22fbc785ee36fa57399c7da90f6b01c344ec9ccbc3f2b36f"),
    "yolox_s.bin": (17913938, "8ccdb0f08d77ebd6acf5b5f672eef42faec1b4f26485359fb16c9bf9d4e245d5"),
}
type Box = tuple[float, float, float, float, float]  # 送交跟踪器的 xyxy 及人体置信度。


def sample_size(channel: Channel, *, detail: bool, native: bool) -> tuple[int, int]:
    """实时订阅、离线解码和遮挡共用的输入画幅约定。

    :param channel: 当前机位，提供原图尺寸。
    :param detail: 是否请求细节画幅。
    :param native: 是否请求原画幅。
    :returns: 检测前图像的宽、高。
    """
    if native and detail:
        raise ValueError("分析画幅冲突")
    return channel.size if native else DETAIL_SIZE if detail else (WIDTH, HEIGHT)


def mask(channel: Channel, pixels: bytes, *, detail: bool = False, native: bool = False) -> bytes:
    """在当前分辨率遮蔽排除区的并集，禁止未遮挡像素参与任何推理。

    :param channel: 当前机位的归一化遮挡规则。
    :param pixels: 采集或回放提供的紧凑 BGR24 图像。
    :param detail: 当前是否为细节订阅。
    :param native: 当前是否为原画幅订阅。
    :returns: 同画幅的已遮挡图像。
    """
    width, height = sample_size(channel, detail=detail, native=native)
    if len(pixels) != height * width * 3:
        raise ValueError("BGR24 画幅无效")
    if not channel.exclude:
        return pixels
    image = np.frombuffer(pixels, np.uint8).reshape(height, width, 3).copy()
    for polygon in channel.exclude:
        points = np.rint(np.array(polygon) * (width, height)).astype(np.int32)
        cv2.fillPoly(image, [points], (0, 0, 0))
    return bytes(image)


def standard_image(channel: Channel, masked: bytes) -> bytes:
    """将已遮挡的采样图还原到业务坐标系，边界按标准画幅再次遮挡。

    :param channel: 当前机位。
    :param masked: 订阅中的已遮挡同帧图像。
    :returns: 供预览和交接共用的 BGR24 标准画幅。
    """
    width, height = channel.size
    source = np.frombuffer(masked, np.uint8).reshape(height, width, 3)
    return mask(channel, cv2.resize(source, (WIDTH, HEIGHT)).tobytes())


def _verify(xml: Path) -> None:
    """在装载插件前核验本地官方模型的名称、大小及摘要。

    :param xml: 部署账号拥有的只读模型目录内的 XML。
    :raises ValueError: 未登记的模型、符号链接、截断文件或错误的权重组合。
    """
    if xml.name != "yolox_s.xml":
        raise ValueError("仅支持已登记的 yolox_s.xml")
    for name, (size, digest) in _FILES.items():
        path = xml.with_name(name)
        info = path.lstat()
        if not S_ISREG(info.st_mode) or info.st_size != size:
            raise ValueError(f"模型文件不符 {name}")
        with path.open("rb") as source:
            if file_digest(source, "sha256").hexdigest() != digest:
                raise ValueError(f"模型摘要不符 {name}")


def _box(size: tuple[int, int], rect: tuple[int, int, int, int], score: float) -> Box:
    """将插件已经还原的源像素矩形变换到业务画幅。

    :param size: 原始画幅宽高。
    :param rect: 原图左上角及宽高。
    :param score: 插件返回的人体置信度。
    :returns: 业务画幅上的左上角、右下角及分数。
    :raises ValueError: 非法观测不得解释为成功空场。
    """
    width, height = size
    x, y, w, h = rect
    if not (0 <= x < x + w <= width and 0 <= y < y + h <= height and 0 <= score <= 1):
        raise ValueError("人体检测元数据越界")
    return x * WIDTH / width, y * HEIGHT / height, (x + w) * WIDTH / width, (y + h) * HEIGHT / height, score


class _Pipeline:
    """同画幅的通道复用一条管线。不同画幅保持各自的协商结果并共享推理实例。"""

    def __init__(self, xml: Path, size: tuple[int, int], instance: str) -> None:
        """固定 CPU 设备，订阅样本和总线错误事件，避免反复协商模型。

        :param xml: 已核验的工件。
        :param size: P0 授权画幅。
        :param instance: 本进程当前检测器的共享实例名。
        """
        from gi.repository import Gst

        width, height = size
        self._events: SimpleQueue[Gst.Sample | OSError] = SimpleQueue()
        self._ticket = 0
        self._size = size
        graph = Gst.parse_launch(
            "appsrc name=source format=time is-live=true max-buffers=1 max-bytes=0 ! "
            "gvadetect name=detect device=CPU inference-region=full-frame inference-interval=1 "
            "scheduling-policy=latency batch-size=1 nireq=1 "
            "ie-config=INFERENCE_NUM_THREADS=6,NUM_STREAMS=1,ENABLE_CPU_PINNING=NO ! "
            "appsink name=sink async=false sync=false emit-signals=true max-buffers=1 enable-last-sample=false"
        )
        if not isinstance(graph, Gst.Pipeline):
            raise OSError("无法创建 CPU 检测管线")
        source = graph.get_by_name("source")
        detect = graph.get_by_name("detect")
        sink = graph.get_by_name("sink")
        bus = graph.get_bus()
        if source is None or detect is None or sink is None or bus is None:
            raise OSError("CPU 检测管线缺少元件或总线")
        self._graph, self._source, self._sink, self._bus = graph, source, sink, bus
        self._source.set_property("caps", Gst.Caps.from_string(
            f"video/x-raw,format=BGR,width={width},height={height},framerate=0/1"))
        detect.set_property("model", str(xml))
        detect.set_property("threshold", LOW_CONFIDENCE)
        detect.set_property("model-instance-id", instance)
        self._handler = self._sink.connect("new-sample", self._result)
        self._bus.set_sync_handler(self._message)
        if self._graph.set_state(Gst.State.PLAYING) == Gst.StateChangeReturn.FAILURE:
            self.close()
            raise OSError("无法启动 CPU 检测管线")

    def _result(self, sink: Gst.Element) -> Gst.FlowReturn:
        """插件线程只交付对应样本，所有轨迹和业务状态均由原写入线程维护。

        :param sink: 产生完成事件的 appsink。
        :returns: 向管线确认交付，异常停止时通知结束。
        """
        from gi.repository import Gst

        sample = sink.emit("pull-sample")
        if sample is None:
            self._events.put(OSError("未取得 CPU 检测结果"))
            return Gst.FlowReturn.ERROR
        self._events.put(sample)
        return Gst.FlowReturn.OK

    def _message(self, bus: Gst.Bus, message: Gst.Message) -> Gst.BusSyncReply:
        """将故障送回调用者，消费非业务消息以免常驻总线积压。

        :param bus: 当前管线的总线。
        :param message: 元件状态或故障。
        :returns: 消息已处理，不进入异步总线队列。
        """
        from gi.repository import Gst

        if message.type == Gst.MessageType.ERROR:
            self._events.put(OSError(f"CPU 检测失败 {message.parse_error()[0].message}"))
        elif message.type == Gst.MessageType.EOS:
            self._events.put(OSError("CPU 检测管线意外结束"))
        return Gst.BusSyncReply.DROP

    def infer(self, pixels: bytes) -> list[Box]:
        """每次只提交一帧，按提交编号核对返回事件，源时钟仍由外层样本持有。

        :param pixels: 已遮挡的原图 BGR24。
        :returns: 本帧的人体实测，含低分候选。
        :raises OSError: 插件故障或超时，禁止串到下一帧。
        """
        from gi.repository import Gst

        from gstgva import VideoFrame

        width, height = self._size
        # GStreamer 的 BGR 默认按四字节对齐，P0 传输的是紧凑行。
        padding = (-width * 3) % 4
        if padding:
            rows = np.frombuffer(pixels, np.uint8).reshape(height, width * 3)
            pixels = np.pad(rows, ((0, 0), (0, padding))).tobytes()
        buffer = Gst.Buffer.new_wrapped(pixels)
        self._ticket += 1
        buffer.pts = self._ticket
        if self._source.emit("push-buffer", buffer) != Gst.FlowReturn.OK:
            raise OSError("无法提交 CPU 检测帧")
        try:
            sample = self._events.get(timeout=10)
        except Empty as exc:
            raise OSError("单帧 CPU 推理超时") from exc
        if isinstance(sample, OSError):
            raise sample
        result = sample.get_buffer()
        caps = sample.get_caps()
        if result is None or caps is None or result.pts != self._ticket:
            raise OSError("CPU 检测结果与输入不匹配")
        frame = VideoFrame(result, caps=caps)
        return [_box(self._size, region.rect(), region.confidence()) for region in frame.regions()
                if region.label() == "person"]

    def close(self) -> None:
        """停止处理并断开回调，释放管线持有的最后一帧及模型引用。"""
        from gi.repository import Gst

        self._graph.set_state(Gst.State.NULL)
        self._bus.set_sync_handler(None)
        self._sink.disconnect(self._handler)


class Detector:
    """由单写入者顺序调用的全店共享 CPU 检测器。"""

    name = "yolox-s-fp16"

    def __init__(self, xml: Path, *, sizes: Iterable[tuple[int, int]] = ()) -> None:
        """验证固定模型及实际插件，未安装或错误版本直接拒绝启动。

        :param xml: 本地模型 XML，权重与其同目录。
        :param sizes: 计划中的原始画幅，在订阅第一帧前完成管线协商。
        """
        _verify(xml)
        import gi

        gi.require_version("Gst", "1.0")
        from gi.repository import Gst

        Gst.init(None)
        factory = Gst.ElementFactory.find("gvadetect")
        plugin = factory.get_plugin() if factory else None
        if not plugin or plugin.get_version() != "2026.3.0":
            raise OSError("需要 Intel DL Streamer 2026.3.0 gvadetect")
        cv2.setNumThreads(1)
        self._xml = xml.absolute()
        self._streams: dict[tuple[int, int], _Pipeline] = {}
        self._closed = False
        try:
            for size in set(sizes):
                self._stream(size)
        except BaseException:
            self.close()
            raise

    def __enter__(self) -> Self:
        """绑定进程或回放的生命周期。

        :returns: 当前检测器。
        """
        return self

    def __exit__(self, kind: type[BaseException] | None, error: BaseException | None,
                 trace: TracebackType | None) -> None:
        """正常退出、撤权或故障时释放所有原生管线。

        :param kind: 异常类型。
        :param error: 退出时的异常。
        :param trace: 异常调用栈。
        """
        self.close()

    def close(self) -> None:
        """停止使用本轮模型，重复关闭没有副作用。"""
        self._closed = True
        for stream in self._streams.values():
            stream.close()
        self._streams.clear()

    def _stream(self, size: tuple[int, int]) -> _Pipeline:
        """按协商画幅装载管线，首次启动及异常后的重建使用相同推理实例名。

        :param size: 机位授权画幅。
        :returns: 同画幅机位共用的管线。
        """
        if size not in self._streams:
            self._streams[size] = _Pipeline(self._xml, size, f"traffic-{id(self)}")
        return self._streams[size]

    def detect(self, pixels: bytes, *, size: tuple[int, int]) -> list[Box]:
        """接收已经通过授权检查的原图。每种核准画幅只协商一次。

        :param pixels: 已遮挡的紧凑 BGR 图。
        :param size: 机位授权的原画幅宽高。
        :returns: 统一业务坐标的实测框。
        """
        if self._closed:
            raise RuntimeError("检测器已关闭")
        if min(size) <= 0 or len(pixels) != size[0] * size[1] * 3:
            raise ValueError("检测输入与机位画幅不符")
        stream = self._stream(size)
        try:
            return stream.infer(pixels)
        except OSError:
            # 超时或异步失败的管线可能仍有迟到的结果，禁止复用其队列。
            self._streams.pop(size).close()
            raise
