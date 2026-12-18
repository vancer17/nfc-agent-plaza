"""客流离线验收回归。重点保证跨桶错位、漏行、截断和拒配不会从分母消失。"""

import importlib.util
import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from traffic.validation import Row, score


def _samples(start: int, end: int) -> list[Row]:
    """完整标注的逐秒空场，正向事件在具体测试中独立增加。"""
    return [{"key": "a", "kind": "sample", "at": t, "count": 0} for t in range(start, end)]


def _window(kind: str, end: int) -> Row:
    """对单一机位从零秒开始冻结一段计划。"""
    return {"key": "a", "kind": kind, "start": 0, "end": end}


def _event(kind: str, at: float, seconds: float = 0) -> Row:
    """使用回放对外的匿名事件结构。"""
    return {"key": "a", "kind": kind, "at": at, "seconds": seconds}


def _metric(result: Row, name: str) -> Row:
    """读取当前启用项的分项指标。"""
    value = result[name]
    if not isinstance(value, dict):
        raise TypeError("验收分项缺失")
    return value


class ValidationTest(unittest.TestCase):
    """对外计分口径与 CLI 文件契约。"""

    def test_missing_rows_weighted_counts_and_strata(self) -> None:
        """高峰整段缺测不能用空场覆盖稀释，可比 MAE 按有效时长加权。"""
        plan: list[Row] = [dict(_window("zone", 2), stratum="quiet"),
                           dict(_window("zone", 4), start=2, stratum="peak")]
        truth = _samples(0, 4)
        observed = _samples(0, 2)
        observed[1].update(valid=0.5, count=3)
        rows = {row["stratum"]: row for row in score(plan, truth, observed)}
        self.assertEqual(rows["all"]["missing_rows"], 2)
        self.assertEqual(rows["all"]["coverage"], 1.5 / 4)
        self.assertEqual(rows["quiet"]["mae"], 1.0)
        self.assertEqual(rows["quiet"]["person_seconds_bias"], 1.5)
        self.assertIsNone(rows["peak"]["mae"])
        self.assertEqual(rows["peak"]["coverage"], 0)

    def test_reject_overlap_and_duplicate(self) -> None:
        """互斥计划、逐秒观测唯一，配置外的时间不自动扩充试验。"""
        window = _window("door", 10)
        with self.assertRaises(ValueError):
            score([window, window], [], [])
        with self.assertRaises(ValueError):
            score([window], _samples(0, 11), [])
        with self.assertRaises(ValueError):
            score([window], [], _samples(0, 2) + _samples(1, 2))

    def test_link_unknown_and_wrong(self) -> None:
        """错配同时损害精确率和召回，明确的单镜案例提供无对应人误配率分母。"""
        truth: list[Row] = [{"key": "a", "kind": "link", "at": i, "case": f"c{i}", "match": match}
                            for i, match in enumerate(("x", "y", None, "z", "w"))]
        observed = [dict(row, match=match) for row, match in zip(truth[:4], ("x", "z", "w", None), strict=True)]
        result, = score([_window("link", 10)], truth, observed)
        self.assertEqual(result["precision"], 1 / 3)
        self.assertEqual(result["recall"], 1 / 4)
        self.assertEqual(result["unmatched_false_rate"], 1.0)
        self.assertEqual(result["rejected"], 1)
        self.assertEqual(result["missing_cases"], 1)
        self.assertNotIn("c1", json.dumps(result))
        observed[1]["match"] = "x"
        with self.assertRaises(ValueError):
            score([_window("link", 10)], truth, observed)

    def test_cli_jsonl(self) -> None:
        """混用 JSON 数组与逐行回放文件，未核验秒不能通过有效零值替代。"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            (root / "plan.json").write_text(json.dumps([_window("view", 2)]))
            (root / "truth.json").write_text(json.dumps(_samples(0, 2)))
            (root / "observed.jsonl").write_text(json.dumps(_samples(0, 1)[0]) + "\n")
            result = subprocess.run([sys.executable, "-B", "-m", "traffic.validation", root / "plan.json",
                                     root / "truth.json", root / "observed.jsonl"],
                                    cwd=Path(__file__).resolve().parents[1], capture_output=True,
                                    text=True, timeout=10, check=True)
        row, = json.loads(result.stdout)
        self.assertEqual(row["coverage"], 0.5)
        self.assertEqual(row["mae"], 0.0)


@unittest.skipUnless(importlib.util.find_spec("scipy"), "P1 离线配对需安装 SciPy")
class MatchingTest(unittest.TestCase):
    """使用实际稀疏求解器，按独立计划核对事件与时长。"""

    def test_missing_plan_window_and_no_detection(self) -> None:
        """四段漏掉一段是 75% 覆盖，人工事件漏检与系统有效零值分开统计。"""
        truth = _samples(0, 3600) + [_event("in", 10), _event("in", 1900)]
        observed = _samples(0, 1800) + _samples(2700, 3600)
        result, = score([_window("door", 3600)], truth, observed)
        metric = _metric(result, "in")
        self.assertEqual(result["coverage"], 0.75)
        self.assertEqual(metric["uncovered"], 1)
        self.assertEqual(metric["missed"], 2)
        self.assertEqual(metric["wape"], 1.0)

    def test_no_cancellation_of_duplicates(self) -> None:
        """总数一致时，漏计和重复仍应从逐事件精确率及召回率体现。"""
        samples = _samples(0, 30)
        events = [_event("in", at) for at in range(0, 30, 3)]
        result, = score([_window("door", 30)], samples + events, samples + events[:8] + events[:2])
        metric = _metric(result, "in")
        self.assertEqual(metric["wape"], 0.0)
        self.assertEqual(metric["precision"], 0.8)
        self.assertEqual(metric["recall"], 0.8)
        self.assertIsNone(_metric(result, "out")["wape"])

    def test_global_match_cross_bucket(self) -> None:
        """首个真值若贪心配最近事件会漏一个，统一匹配后仍单列跨桶时间误差。"""
        samples = _samples(897, 904)
        truth = samples + [_event("in", 899.9), _event("in", 900.9), _event("out", 899.8)]
        observed = samples + [_event("in", 899.0), _event("in", 900.1), _event("out", 900.2)]
        result, = score([_window("door", 904)], truth, observed)
        self.assertEqual(_metric(result, "in")["matched"], 2)
        self.assertEqual(_metric(result, "out")["cross_bucket_matches"], 1)
        self.assertEqual(_metric(result, "out")["wape"], 2)

    def test_gap_and_truncation_dont_improve_recall(self) -> None:
        """100 个完整段中算法仅确认 80 个，截断的 20 个仍计入分母。"""
        samples = _samples(0, 200)
        events = [_event("dwell", i, 1) for i in range(1, 200, 2)]
        truth = samples + events
        observed = samples + events[:80] + [_event("right", i) for i in range(161, 200, 2)]
        result, = score([_window("zone", 200)], truth, observed)
        measure = _metric(result, "dwell")
        self.assertEqual(measure["recall"], 0.8)
        self.assertEqual(measure["truncated"], 20)
        self.assertEqual(measure["missed"], 20)

    def test_iou_and_gap(self) -> None:
        """时长相同但不重叠时禁止配对，跨越采集缺口也不作为有效匹配。"""
        truth = _samples(0, 30) + [_event("visible", 5, 4), _event("visible", 15, 4), _event("visible", 25, 4)]
        observed = _samples(0, 30) + [_event("visible", 5, 2), _event("visible", 10, 4), _event("visible", 25, 4)]
        observed[23]["valid"] = 0
        result, = score([_window("view", 30)], truth, observed)
        measure = _metric(result, "visible")
        self.assertEqual(measure["matched"], 1)
        self.assertEqual(measure["uncovered"], 1)
        self.assertEqual(measure["p50_abs_seconds"], 2.0)
        self.assertEqual(measure["recall"], 1 / 3)
