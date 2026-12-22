"""本机监控桥的分析订阅。

同机位、来源代次及图像需求的多个窗口共用一个已核验的 Unix 订阅。每个窗口只持有
一个待发值，慢窗口不能阻塞其他窗口。撤销或关闭最后一个窗口时同步回收上游任务。
"""

import asyncio
import time
from collections.abc import AsyncIterator
from contextlib import aclosing, asynccontextmanager
from dataclasses import dataclass, field
from pathlib import Path

from traffic import AnalysisFrame, Plan, stream_analysis

type _Key = tuple[str, str, bool]  # 机位、当前 P0 来源代次、是否需同帧图像。
type _Queue = asyncio.Queue[AnalysisFrame | None]  # None 表示等待或失效，空场是带空框的实测。


@dataclass(slots=True)
class _Group:
    """所有注册、覆盖和移除操作在监控桥事件循环中同步完成。"""

    viewers: dict[_Queue, asyncio.Event | None] = field(default_factory=dict)
    latest: AnalysisFrame | None = None
    ready: bool = False
    reader: asyncio.Task[None] | None = None

    def publish(self, item: AnalysisFrame | None) -> None:
        """覆盖未交付的观测，合并重复失效事件。

        :param item: 已通过上游校验的最新结果或失效状态。
        """
        if self.ready and self.latest is None and item is None:
            return
        self.latest, self.ready = item, True
        for queue, changed in self.viewers.items():
            if queue.full():
                queue.get_nowait()
            queue.put_nowait(item)
            if changed:
                changed.set()


class Observations:
    """按相同授权范围复用长连接，为每个媒体窗口保留独立的最新观测。"""

    def __init__(self, runtime: Path, plan: Plan) -> None:
        """记录本轮固定的计划范围，尚无观看者时不打开连接。

        :param runtime: 监控桥所在的本机私有目录。
        :param plan: 当前监控计划。
        """
        self.runtime = runtime
        self.plan = plan
        self._groups: dict[_Key, _Group] = {}

    async def _read(self, key: _Key, group: _Group) -> None:
        """等待真实推送，仅在连接断开时带退避重连，授权拒绝后停止读取。

        :param key: 本次订阅的固定来源及负载。
        :param group: 共享该连接的窗口。
        """
        channel, epoch, image = key
        delay = .1
        while group.viewers and self.plan.active(time.time()):
            try:
                source = stream_analysis(self.runtime, self.plan, channel, epoch, image=image)
                async with aclosing(source):
                    async for item in source:
                        if item is not None:
                            delay = .1
                            if abs(time.time() - item.frame.utc) > 1.1:
                                item = None
                        group.publish(item)
            except (PermissionError, ValueError, OverflowError, RecursionError):
                group.publish(None)
                return
            except (OSError, asyncio.IncompleteReadError):
                group.publish(None)
            await asyncio.sleep(delay)
            delay = min(5., delay * 2)

    @asynccontextmanager
    async def watch(self, channel: str, epoch: str, *, image: bool = False,
                    changed: asyncio.Event | None = None) -> AsyncIterator[_Queue]:
        """进入后先得到已有快照，随后等待新帧或失效通知。

        :param channel: 已授权机位。
        :param epoch: 播放时钟已核对的 P0 来源代次。
        :param image: 同帧 JPEG 需要图像，原画幅只用元数据。
        :param changed: 同时等待播放时间映射时共用的唤醒信号。
        :yields: 容量为一的窗口私有队列。
        """
        key = channel, epoch, image
        group = self._groups.setdefault(key, _Group())
        queue: _Queue = asyncio.Queue(1)
        group.viewers[queue] = changed
        if group.ready:
            queue.put_nowait(group.latest)
            if changed:
                changed.set()
        if group.reader is None:
            group.reader = asyncio.create_task(self._read(key, group))
        try:
            yield queue
        finally:
            del group.viewers[queue]
            if not group.viewers and self._groups.pop(key, None) is group:
                group.reader.cancel()
                await asyncio.gather(group.reader, return_exceptions=True)

    async def close(self) -> None:
        """服务退出时取消所有剩余连接，唤醒仍持有窗口的调用方。"""
        readers = []
        for group in self._groups.values():
            group.publish(None)
            if group.reader:
                group.reader.cancel()
                readers.append(group.reader)
        self._groups.clear()
        await asyncio.gather(*readers, return_exceptions=True)
