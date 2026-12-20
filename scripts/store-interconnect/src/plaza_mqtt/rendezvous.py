"""P2-R0-M5 单条失联关系的公共相遇窗口。

调用方提供 Unix 秒、单调秒和校时状态。公共分钟取北京时间，故障年龄、
人工请求及已开启窗口的剩余时间只看单调时钟。这里只计算上线机会，不发起
网络请求，且不能用计算结果代替本地授权或消息时效校验。
"""

import ctypes
import math
import os
import sys
from dataclasses import dataclass

from .credentials import BEIJING
from .pairing import _hex
from .relations import SKEW

_BEIJING_MINUTES = int(BEIJING.utcoffset(None).total_seconds() // 60)
_WIDTH = 30
_FIRST = 60


RETRYABLE = frozenset(
    {
        "closed",
        "path",
        "network",
        "heartbeat",
        "control_timeout",
        "expired",
        "ice",
        "ready",
        "dtls",
        "no_candidate",
        "stun_dns",
        "contact",
        "window",
    }
)
_BACKOFF = (1, 2, 4, 8, 12)


def backoff(failures: int) -> float:
    """在同一次故障内逐步放缓重连，调用者按本轮剩余窗口截断。

    :param failures: 本次故障内已结束的退避次数。
    """
    return _BACKOFF[min(failures, len(_BACKOFF) - 1)]


class _NtpTime(ctypes.Structure):
    """Linux x86_64 的 glibc sys/timex.h 只读 ntptimeval，保留全部 ABI 字段。"""

    _fields_ = [
        ("seconds", ctypes.c_long),
        ("micros", ctypes.c_long),
        ("max_error", ctypes.c_long),
        ("estimated_error", ctypes.c_long),
        ("tai", ctypes.c_long),
        ("reserved", ctypes.c_long * 4),
    ]


def synchronized() -> bool:
    """直接只读查询内核校时状态，隔离网络无需访问宿主机的 D-Bus 套接字。"""
    if (
        sys.platform != "linux"
        or os.uname().machine != "x86_64"
        or ctypes.sizeof(_NtpTime) != 72
    ):
        return False
    try:
        read = ctypes.CDLL(None).ntp_gettimex
        read.argtypes = [ctypes.POINTER(_NtpTime)]
        read.restype = ctypes.c_int
        state: int = read(ctypes.byref(_NtpTime()))
    except (AttributeError, OSError):
        return False
    # TIME_OK 与闰秒过渡状态有效，TIME_ERROR (5) 或系统调用失败均拒绝。
    return 0 <= state < 5


def _period(age: float) -> int:
    """由本端本次故障已持续的秒数确定参加公共窗口的分钟周期。

    :param age: 故障年龄。检查当前窗口开启时的档位时可略早于首次断线。
    :return: 零表示初始持续监听期。
    """
    if age < _FIRST:
        return 0
    if age < 5 * 60:
        return 1
    if age < 30 * 60:
        return 5
    if age < 24 * 3600:
        return 15
    return 60


def _check_times(wall: float, now: float) -> None:
    """拒绝无穷值和无法比较的时间，避免调度被误判为常开或常闭。

    :param wall: Unix 秒。
    :param now: 本地单调秒。
    """
    if not math.isfinite(wall) or not math.isfinite(now):
        raise ValueError("时钟采样无效")


@dataclass(frozen=True)
class Window:
    """本次上线判断。remaining 和 wait 均以秒计，period 以分钟计。"""

    period: int
    remaining: float
    wait: float
    diagnostic: str

    @property
    def active(self) -> bool:
        """只有仍有正数监听时间时允许尝试上线。"""
        return self.remaining > 0


class Rendezvous:
    """每次失联单独维护一份计划。人工重试不重置故障年龄或关系偏移。"""

    def __init__(self, tag: str, wall: float, now: float, *, age: float = 0) -> None:
        """由双方确认的 M2 随机关系标签固定派生相同的秒偏移。

        :param tag: 双方已核实的关系标签，不随设备启动和连接轮次变化。
        :param wall: 本机初次采样的 Unix 秒。
        :param now: 与初次采样对应的单调时间。
        :param age: 本端已确认的故障持续秒数。
        """
        _check_times(wall, now)
        if age < 0 or not math.isfinite(age):
            raise ValueError("故障年龄无效")
        self.offset = int(_hex(tag), 16) % _WIDTH
        self._since = now - age
        self._until = now
        self._minute: int | None = None
        self._clock_base = wall - now
        self._previous = now
        self._due: float | None = None

    def poll(
        self, wall: float, now: float, *, manual: bool = False, synced: bool = True
    ) -> Window:
        """重新判断当前窗口并给出下次应检查的时间。

        :param wall: 当前 Unix 秒，决定当前北京时间公共分钟。
        :param now: 本地单调秒，不能倒退。
        :param manual: 本次是否收到人工立即重连请求，仅本次调用生效。
        :param synced: 调用方是否确认本机已校时。未校时期间拒绝上线。
        :return: 窗口剩余时间或下次可上线的等待时间，以及本次时钟诊断。
        """
        _check_times(wall, now)
        if now < self._previous:
            raise ValueError("单调时间倒退")
        self._previous = now
        age = now - self._since
        period = _period(age)
        if not synced:
            self._due = now + 1
            return Window(period, 0, 1, "unsynced")
        diagnostic = "ok"
        if abs(wall - now - self._clock_base) > SKEW:
            diagnostic = "clock_jump"
            self._clock_base = wall - now
        elif self._due is not None and now > self._due + SKEW:
            diagnostic = "wake"

        # 先扣除共同偏移，再按窗口起点的故障年龄判断资格。跨档时保留已开窗口。
        minute, phase = divmod(wall - self.offset, 60)
        local = int(minute) + _BEIJING_MINUTES
        opened = _period(age - phase)
        if (
            phase < _WIDTH
            and local != self._minute
            and (not opened or local % opened == 0)
        ):
            self._minute = local
            self._until = max(self._until, now + _WIDTH - phase)
        if manual:
            self._until = max(self._until, now + _WIDTH)
        remaining = max(self._until - now, _FIRST - age)
        if remaining > 0:
            self._due = now + remaining
            return Window(period, remaining, 0, diagnostic)

        # 各档周期整除后一档。若下一候选分钟已进入更慢的档位，直接跳到
        # 那一档合格的分钟。每次重算都严格升档，无逐分钟轮询或无界试错。
        step = period
        while True:
            minutes = step - local % step
            wait = minutes * 60 - phase
            target = _period(age + wait)
            if (local + minutes) % target == 0:
                self._due = now + wait
                return Window(period, 0, wait, diagnostic)
            step = target
