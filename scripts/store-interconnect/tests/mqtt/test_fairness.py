"""M6 固定单调时钟下的关系公平性和节点发布预算。

模拟 50 家门店持续提交任务，其中两家分别不断发起人工重连和续发协商消息。
matrix() 只输出调度次数及时间统计，不创建 MQTT 客户端或真实账户。
"""

import math
import unittest
from collections import Counter, deque

from plaza_mqtt import FairQueue, PublishPacer


def matrix() -> dict[str, int | float]:
    """连续调度四轮普通关系，记录相邻两次服务的最大间隔和任意一秒发布峰值。"""
    total = 50
    rounds = 4
    queue = FairQueue[int](capacity=total)
    pacer = PublishPacer()
    for key in range(total):
        queue.put(str(key), key, user=key == 0, started=key == 1)
    bound = queue.wait_bound
    counts: Counter[int] = Counter()
    times: deque[float] = deque()
    previous = [(0, 0.0)] * total
    now = max_wait = 0.0
    peak = max_gap = 0
    # 即使调度退化也有明确的结束条件，避免饥饿时测试自身卡死。
    for step in range(1, bound * rounds + 1):
        now += pacer.delay(now)
        key = queue.pop()
        pacer.record(now)
        while times and now - times[0] >= 1:
            times.popleft()
        times.append(now)
        peak = max(peak, len(times))
        last_step, last_time = previous[key]
        max_gap = max(max_gap, step - last_step)
        max_wait = max(max_wait, now - last_time)
        previous[key] = step, now
        counts[key] += 1
        queue.put(str(key), key, user=key == 0, started=key == 1)
        if min(counts[k] for k in range(total)) >= rounds:
            break
    return {
        "relations": total,
        "dispatches": sum(counts.values()),
        "manual": counts[0],
        "started": counts[1],
        "minimum_per_relation": min(counts[k] for k in range(total)),
        "wait_bound_pops": bound,
        "max_gap_pops": max_gap,
        "max_gap_s": round(max_wait, 3),
        "peak_1s": peak,
    }


class FairQueueTests(unittest.TestCase):
    """从调用方可见的顺序、拒绝和等待验证节点调度。"""

    def test_sustained_priority(self) -> None:
        """持续优先请求既获得更多机会，也不阻断任何一家普通门店。"""
        stats = matrix()
        self.assertEqual(stats["minimum_per_relation"], 4)
        self.assertEqual(stats["manual"], stats["started"])
        self.assertGreater(stats["manual"], stats["minimum_per_relation"])
        self.assertLessEqual(stats["max_gap_pops"], stats["wait_bound_pops"])
        self.assertEqual(stats["peak_1s"], 8)

    def test_arriving_keys_cannot_starve_older_heads(self) -> None:
        """即使每次都加入新优先关系，先前公布的队首界限仍然成立。"""
        queue = FairQueue[str]()
        for key in ("a", "b", "c"):
            queue.put(key, key)
        bound = queue.wait_bound
        order = []
        for step in range(bound):
            queue.put(str(step), "人工", user=True)
            item = queue.pop()
            if item != "人工":
                order.append(item)
        self.assertEqual(order, ["a", "b", "c"])
        self.assertEqual(bound, 9)

    def test_fifo_capacity_and_rotation(self) -> None:
        """限额按条计，同一关系不抢跑，队首出队后关系转到尾部。"""
        with self.assertRaises(ValueError):
            FairQueue[int](0)
        queue = FairQueue[int](capacity=4)
        queue.put("a", 1)
        queue.put("a", 2, started=True)
        queue.put("a", 3)
        queue.put("b", 4, user=True)
        with self.assertRaises(OverflowError):
            queue.put("c", 5)
        self.assertEqual(len(queue), 4)
        self.assertEqual(queue.pop(), 4)
        queue.put("c", 5)
        self.assertEqual([queue.pop() for _ in range(4)], [1, 2, 5, 3])
        self.assertEqual(queue.wait_bound, 0)
        with self.assertRaises(IndexError):
            queue.pop()


class PublishPacerTests(unittest.TestCase):
    """检查跨秒突发和发布时钟异常。"""

    def test_sliding_window(self) -> None:
        """跨自然秒边界没有新配额，各次发送按原先时间分别归还名额。"""
        pacer = PublishPacer()
        for step in range(8):
            pacer.record(0.9 + step / 100)
        with self.assertRaises(ValueError):
            pacer.record(1.0)
        self.assertGreater(pacer.delay(1.9), 0)
        next_send = 1.9 + pacer.delay(1.9)
        pacer.record(next_send)
        self.assertAlmostEqual(pacer.delay(next_send), 0.01)
        pacer.record(100.0)
        self.assertEqual(pacer.delay(100.0), 0)

    def test_invalid_samples(self) -> None:
        """非有限值和倒退时间不能提前清空窗口或毒化后续计时。"""
        pacer = PublishPacer()
        pacer.delay(10.0)
        for value in (math.inf, -math.inf, math.nan, 9.0):
            with self.assertRaises(ValueError):
                pacer.record(value)
        pacer.record(10.0)
