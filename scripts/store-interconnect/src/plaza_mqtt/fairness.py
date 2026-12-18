"""P2-R0-M6 总部恢复与发布的节点级调度。

恢复待办使用有界队列，按关系轮转。一个节点的所有发布共用
一个单调时钟限流器，由调用方串行使用。调度不持有凭据，不读系统时钟，
不负责授权、消息时效检查或网络重试。
"""

import math
from collections import deque

from .signals import PUBLISH_LIMIT

_MAX_BYPASSES = 2
_WINDOW = 1.02  # 发送记账到实际交付网络层之间预留 20 毫秒余量。


class FairQueue[T]:
    """同一关系严格顺序处理。人工与已开始的协商可有限次越过最早等待的关系。"""

    def __init__(self, capacity: int = 256) -> None:
        """按待办总条数限制内存，包括同一关系的后续消息。

        :param capacity: 队列可容纳的最大条数。
        """
        if capacity < 1:
            raise ValueError("队列容量必须为正数")
        self._capacity = capacity
        self._lanes: dict[str, deque[tuple[T, bool]]] = {}
        self._size = 0
        self._bypasses = 0

    def __len__(self) -> int:
        """返回所有关系尚待调度的条数。"""
        return self._size

    @property
    def wait_bound(self) -> int:
        """给出此刻各关系队首必定出队所需的最大出队次数，含队首自身。

        每次最早等待者至多被越过两次。新关系和刚轮到的关系都排在队尾，
        所以当前队首的界限不会因后续入队增大。此界限不含网络或 ICE 等待时间。
        """
        return (_MAX_BYPASSES + 1) * len(self._lanes) - self._bypasses

    def put(
        self, key: str, item: T, *, user: bool = False, started: bool = False
    ) -> None:
        """在本关系的队尾登记一项，不让后来的紧急消息打乱协议顺序。

        :param key: 节点内稳定、唯一的关系标识。
        :param item: 待恢复关系或待发信令。
        :param user: 是否由用户主动触发。
        :param started: 是否属于已经开始的协商。
        :raises OverflowError: 队列已满，调用方需处理背压。
        """
        if self._size >= self._capacity:
            raise OverflowError("节点待办队列已满")
        self._lanes.setdefault(key, deque()).append((item, user or started))
        self._size += 1

    def pop(self) -> T:
        """优先从等待最久的紧急队首取一项，达到越过上限时强制轮到最早等待者。

        :return: 本次获调度的待办。
        :raises IndexError: 当前没有待办。
        """
        if not self._lanes:
            raise IndexError("节点待办队列为空")
        oldest = key = next(iter(self._lanes))
        if self._bypasses < _MAX_BYPASSES:
            for candidate, lane in self._lanes.items():
                if lane[0][1]:
                    key = candidate
                    break
        self._bypasses = 0 if key == oldest else self._bypasses + 1
        lane = self._lanes.pop(key)
        item, _ = lane.popleft()
        if lane:
            self._lanes[key] = lane
        self._size -= 1
        return item


class PublishPacer:
    """每个节点任意一秒内至多发起八次发布，切换订阅或重连时保留历史。"""

    def __init__(self) -> None:
        """只保留最近八次实际发起发布的时刻。"""
        self._issued: deque[float] = deque(maxlen=PUBLISH_LIMIT)
        self._previous = -math.inf

    def delay(self, now: float) -> float:
        """在发起发布前查询等待时间，查询本身不消耗配额。

        :param now: 当前单调秒。
        :return: 下次可发布前至少还需等待的秒数。
        """
        if not math.isfinite(now) or now < self._previous:
            raise ValueError("发布时钟无效或倒退")
        self._previous = now
        if len(self._issued) < PUBLISH_LIMIT:
            return 0.0
        return max(0.0, self._issued[0] + _WINDOW - now)

    def record(self, now: float) -> None:
        """紧邻网络调用之前记账，失败和超时也消耗配额。

        :param now: 发起发布时的单调秒。
        :raises ValueError: 未等到可发布时刻或时间无效。
        """
        if self.delay(now) > 0:
            raise ValueError("节点发布速率超限")
        self._issued.append(now)
