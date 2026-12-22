"""只保存当前播放连接已发出的视频时钟，按采集代次和精确源时间匹配分析结果。"""

import asyncio
import time
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from fractions import Fraction
from threading import Lock

from camera_edge.decoder import MAX_AGE_NS

type _Target = tuple[str, str, str, str]  # 控制连接、窗口、会话凭据及机位。


def presentation_window(fps: int) -> int:
    """覆盖一个分析周期及小幅到帧抖动，降低分析频率也不会无限延长。

    :param fps: 计划中的每秒分析帧数。
    :returns: 自实测源时间起的展示限期，单位毫秒。
    """
    return min(300, max(50, round(1000 / fps) + 50))


class Playback:
    """本机媒体线程写入时间映射，查询线程只读。连接结束立即作废。"""

    def __init__(self, media: bool) -> None:
        """两种封装均使用 90 kHz 时间基，RTC 的随机时间原点随连接变化。

        :param media: 真值选择兼容流，其余使用 WebRTC。
        """
        self.notify: Callable[[], None] | None = None
        self.mode = "mse" if media else "rtc"
        self.epoch = ""
        self.entries: deque[tuple[str, Fraction, int, int]] = deque(maxlen=64)
        self.lock = Lock()

    def sent(self, source: Fraction | None, stamp: int, received: int) -> None:
        """无可靠源时间或传输时钟时不生成绑定。

        :param source: 归零前的源 PTS 秒数。
        :param stamp: 本次连接实际发送的媒体时钟。
        :param received: 输入采集端的单调纳秒时间。
        """
        if source is not None and self.epoch:
            with self.lock:
                self.entries.append((self.epoch, source, stamp, received))
            notify = self.notify
            if notify:
                notify()

    def find(self, epoch: str, source: Fraction) -> int | None:
        """拒绝未投递、不同代次和过期的采样点。

        :param epoch: 当前采集代次。
        :param source: 分析样本的源时间。
        :returns: 精确匹配的播放时钟，无匹配时为空。
        """
        now = time.monotonic_ns()
        with self.lock:
            for generation, pts, stamp, received in reversed(self.entries):
                if epoch == generation == self.epoch and source == pts and 0 <= now - received <= MAX_AGE_NS:
                    return stamp
        return None

    def passed(self, epoch: str, source: Fraction) -> bool:
        """精确查找失败后区分尚待发送与限帧跳过，不能用后续画面的时钟补配。

        :param epoch: 当前采集代次。
        :param source: 尚未匹配的实测源时间。
        :returns: 同代次媒体发送进度是否已到达或越过该时间。
        """
        with self.lock:
            return bool(self.entries) and self.entries[-1][0] == epoch == self.epoch and self.entries[-1][1] >= source


class Timelines:
    """按控制连接、播放窗口、会话凭据及机位隔离映射。"""

    def __init__(self) -> None:
        """生命周期与当前监控桥一致。"""
        self.lock = Lock()
        self.playing: dict[_Target, Playback] = {}
        self.listeners: dict[_Target, set[asyncio.Event]] = {}

    @contextmanager
    def watch(self, key: _Target) -> Iterator[asyncio.Event]:
        """从控制任务注册，可早于媒体协商完成。映射建立、发送及关闭均唤醒订阅。

        :param key: 本次授权和播放窗口。
        :yields: 同一监控事件循环中可合并的播放变化信号。
        """
        event = asyncio.Event()
        self.listeners.setdefault(key, set()).add(event)
        try:
            yield event
        finally:
            listeners = self.listeners[key]
            listeners.remove(event)
            if not listeners:
                del self.listeners[key]

    @contextmanager
    def bind(self, key: _Target, clock: Playback) -> Iterator[None]:
        """仅真实的已授权视频订阅才能创建一个查询入口。

        :param key: 控制连接、窗口、会话凭据和机位的组合。
        :param clock: 本次媒体连接的播放时钟。
        """
        def changed() -> None:
            """RTC 和 MSE 实际发送回调均来自该媒体连接所属的监控事件循环。"""
            for event in self.listeners.get(key, ()):
                event.set()

        with self.lock:
            self.playing[key] = clock
            clock.notify = changed
        changed()
        try:
            yield
        finally:
            with self.lock:
                if self.playing.get(key) is clock:
                    del self.playing[key]
                clock.notify = None
            changed()

    def get(self, key: _Target) -> Playback | None:
        """媒体关闭、跨会话或跨通道均无法获得映射。

        :param key: 当前查看者与播放通道。
        :returns: 本次连接的播放时钟，无对应订阅时为空。
        """
        with self.lock:
            return self.playing.get(key)
