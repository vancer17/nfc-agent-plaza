"""M5 两端独立的固定时钟模拟。只使用合成标签，覆盖全部恢复档位、偏移与时差。

模拟计算双方各自完成订阅后还可共同收发的时间，不使用本地实际日期、时区、
设备账号或网络。matrix() 只返回无身份信息的统计结果，供试验回执复核。
"""

import math
import unittest
from datetime import datetime
from itertools import product

from plaza_mqtt import Rendezvous, Window

_ANCHOR = "2026-12-19T00:00:00+08:00"
_HOUR = datetime.fromisoformat(_ANCHOR).timestamp()
_TAG = f"{12:032x}"
_AGES = {0: 0, 1: 120, 5: 360, 15: 1900, 60: 86500}


def _interval(tag: str, wall: float, period: int) -> tuple[float, float]:
    """模拟只按本端时钟唤醒及订阅，返回从统一起点计算的有效收发区间。

    :param tag: 双方共享的合成关系标签。
    :param wall: 本端具有独立误差的初始 Unix 时间。
    :param period: 本端刚识别失联或已处的退避档位。
    """
    schedule = Rendezvous(tag, wall, 0, age=_AGES[period])
    delay = schedule.poll(wall, 0).wait
    window = schedule.poll(wall + delay, delay)
    if not window.active or window.period != period:
        raise AssertionError("未在预定档位的公共窗口上线")
    return delay + 5, delay + window.remaining


def matrix() -> dict[str, str | int | float]:
    """穷举各档位、共同秒偏移、两端独立整数时差，扣除每端五秒入网与订阅。"""
    skews = range(-3, 4)
    cases = failures = 0
    minimum = math.inf
    for offset in range(30):
        tag = f"{offset:032x}"
        # 选择跨越北京时间午夜的公共整点。初始时刻早于最快端的开窗时刻。
        start = _HOUR + offset - 5
        intervals = [
            _interval(tag, start + skew, period)
            for period, skew in product(_AGES, skews)
        ]
        for left, right in product(intervals, repeat=2):
            overlap = min(left[1], right[1]) - max(left[0], right[0])
            minimum = min(minimum, overlap)
            failures += int(overlap < 19)
            cases += 1
    return {
        "anchor": _ANCHOR,
        "period_pairs": len(_AGES) ** 2,
        "offsets": 30,
        "clock_pairs": len(skews) ** 2,
        "cases": cases,
        "failures": failures,
        "minimum_overlap_s": minimum,
    }


class RendezvousTests(unittest.TestCase):
    """通过公开的调度结果验证真实接入方应遵守的窗口契约。"""

    def test_all_periods_offsets_and_skews(self) -> None:
        """五档任意组合都能在公共整点相遇，包括正负三秒的极端组合。"""
        result = matrix()
        self.assertEqual(result["cases"], 36750)
        self.assertEqual(result["failures"], 0)
        self.assertEqual(result["minimum_overlap_s"], 19)

    def test_independent_wakeups_over_two_dates(self) -> None:
        """两端只按自身建议唤醒，跨越全部档位和午夜仍持续拥有共同接收时段。"""
        for age, skew in product(_AGES.values(), (-3, 3)):
            with self.subTest(age=age, skew=skew):
                start = _HOUR + 35 * 60 + 12 + skew
                plan = Rendezvous(_TAG, start, 0, age=age)
                elapsed = 0.0
                intervals = []
                # 有界推演 26 小时，避免零等待或不断重开的实现令用例无休止运行。
                for _ in range(300):
                    if elapsed >= 26 * 3600:
                        break
                    window = plan.poll(start + elapsed, elapsed)
                    if window.active:
                        intervals.append((elapsed + 5, elapsed + window.remaining))
                    elapsed += window.wait + window.remaining
                self.assertGreaterEqual(elapsed, 26 * 3600)
                for hour in range(1, 27):
                    anchor = hour * 3600 - 35 * 60
                    self.assertTrue(
                        any(
                            opened <= anchor + 8 and closed >= anchor + 27
                            for opened, closed in intervals
                        )
                    )

    def test_first_minute_and_restart(self) -> None:
        """首次监听期按本机识别时间计，重启后双方仍能推导原有偏移。"""
        wall = _HOUR + 50
        plan = Rendezvous(_TAG, wall, 900)
        self.assertEqual(plan.offset, 12)
        self.assertEqual(plan.poll(wall, 900), Window(0, 60, 0, "ok"))
        self.assertTrue(plan.poll(wall + 59.9, 959.9).active)
        closed = plan.poll(wall + 60, 960)
        self.assertEqual(closed, Window(1, 0, 22, "ok"))
        restarted = Rendezvous(_TAG, wall + 60, 4, age=60)
        self.assertEqual(restarted.poll(wall + 60, 4), closed)

    def test_half_open_and_fractional_wall(self) -> None:
        """双方每小时第 12 秒开窗，第 42 秒即不再上线，等待值保留小数。"""
        start = _HOUR + 11.75
        plan = Rendezvous(_TAG, start, 0, age=86400)
        self.assertEqual(plan.poll(start, 0), Window(60, 0, 0.25, "ok"))
        self.assertEqual(plan.poll(_HOUR + 12, 0.25), Window(60, 30, 0, "ok"))
        self.assertEqual(plan.poll(_HOUR + 41.75, 30).remaining, 0.25)
        self.assertEqual(plan.poll(_HOUR + 42, 30.25).wait, 3570)

    def test_open_windows_survive_every_transition(self) -> None:
        """即使刚好跨档后当前分钟不再符合更慢档位，也要保留完整窗口。"""
        for minute, transition, period in [
            (1, 60, 1),
            (1, 300, 5),
            (5, 1800, 15),
            (15, 86400, 60),
        ]:
            start = _HOUR + minute * 60 + 12
            with self.subTest(period=period):
                plan = Rendezvous(_TAG, start, 0, age=transition - 1)
                self.assertEqual(plan.poll(start, 0).remaining, 30)
                self.assertEqual(plan.poll(start + 1, 1), Window(period, 29, 0, "ok"))
                restored = Rendezvous(_TAG, start + 5, 100, age=transition + 4)
                self.assertEqual(restored.poll(start + 5, 100).remaining, 25)
                self.assertFalse(plan.poll(start + 30, 30).active)

    def test_next_wakeup_accounts_for_tier_change(self) -> None:
        """等待期间升档时，不为本已跳过的旧档位窗口安排无效唤醒。"""
        for minute, age, next_minute in [(1, 299, 5), (4, 1790, 15), (14, 86390, 60)]:
            start = _HOUR + minute * 60 + 42
            with self.subTest(age=age):
                plan = Rendezvous(_TAG, start, 0, age=age)
                wait = plan.poll(start, 0).wait
                self.assertEqual(start + wait, _HOUR + next_minute * 60 + 12)
                self.assertEqual(plan.poll(start + wait, wait).remaining, 30)

    def test_manual_overlap_without_reset(self) -> None:
        """单端手工唤醒不会修改故障年龄，也不截断接踵而来的原有公共窗口。"""
        start = _HOUR - 8
        plan = Rendezvous(_TAG, start, 0, age=87000)
        self.assertEqual(plan.poll(start, 0).wait, 20)
        self.assertEqual(plan.poll(start, 0, manual=True), Window(60, 30, 0, "ok"))
        self.assertEqual(plan.poll(start + 30, 30), Window(60, 20, 0, "ok"))
        self.assertEqual(plan.poll(start + 50, 50).wait, 3570)

    def test_clock_anomalies_and_sync(self) -> None:
        """失去校时拒绝上线，跳时告警并保留单调截止，休眠后跳过错过的窗口。"""
        start = _HOUR + 12
        plan = Rendezvous(_TAG, start, 0, age=86500)
        self.assertEqual(
            plan.poll(start, 0, synced=False, manual=True), Window(60, 0, 1, "unsynced")
        )
        self.assertEqual(plan.poll(start + 1, 1).remaining, 29)
        self.assertEqual(plan.poll(start + 100, 2), Window(60, 28, 0, "clock_jump"))
        self.assertEqual(plan.poll(start + 2, 3), Window(60, 27, 0, "clock_jump"))
        self.assertEqual(plan.poll(start + 29, 30).wait, 3571)
        resumed = plan.poll(start + 3700, 3701)
        self.assertEqual(resumed, Window(60, 0, 3500, "wake"))
        self.assertEqual(plan.poll(start + 7200, 7201), Window(60, 30, 0, "ok"))

    def test_bad_samples(self) -> None:
        """拒绝非法标签、无效时间值、负故障时长和单调回退。"""
        with self.assertRaises(ValueError):
            Rendezvous("bad", _HOUR, 0)
        for age in (-1, math.inf, math.nan):
            with self.assertRaises(ValueError):
                Rendezvous(_TAG, _HOUR, 0, age=age)
        plan = Rendezvous(_TAG, _HOUR, 80)
        for wall, now in [(_HOUR, 79), (math.nan, 80), (_HOUR, math.inf)]:
            with self.assertRaises(ValueError):
                plan.poll(wall, now)
