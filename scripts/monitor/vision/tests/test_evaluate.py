"""离线评测只使用匿名时刻，不依赖相机、模型或数据库。"""

from unittest import TestCase

from scripts.monitor.vision.evaluate import evaluate


def _score(visits, events=(), tolerance=1.0):
    channel = {
        "camera": "a",
        "spanSeconds": 20,
        "summary": {"zones": [{"key": "z"}]},
        "events": [
            {"key": "z", "kind": kind, "at": at, "seconds": seconds}
            for kind, at, seconds in events
        ],
    }
    zone = {"camera": "a", "key": "z", "visits": visits}
    return evaluate({"channels": [channel]}, {"zones": [zone]}, tolerance)["zones"][0]


class EvaluationTests(TestCase):
    def test_same_time_multiple_visits_and_open_end(self):
        result = _score(
            [
                {"enter": 1, "exit": 10},
                {"enter": 1, "exit": None},
                {"enter": 5, "exit": 10},
            ],
            [
                ("enter", 1.2, 0),
                ("enter", 5, 0),
                ("enter", 13, 0),
                ("dwell", 10, 8.8),
                ("dwell", 10, 5),
                ("cut", 19, 0),
            ],
        )
        self.assertEqual(result["trueEntries"], 3)
        self.assertEqual(result["detectedEntries"], 3)
        self.assertEqual(result["missedEntries"], 1)
        self.assertEqual(result["falseEntries"], 1)
        self.assertEqual(result["matchedCompleted"], 2)
        self.assertEqual(result["coverage"], 1)
        self.assertEqual(result["dwellMaeSeconds"], 0.1)

    def test_one_to_one_best_assignment_and_duration_error(self):
        # 第二个检测也能匹配第一个真值，但会损失第二个配对。
        result = _score(
            [{"enter": 2, "exit": 9}, {"enter": 3, "exit": 12}],
            [("enter", 1, 0), ("enter", 2.3, 0), ("dwell", 11.9, 1)],
        )
        self.assertEqual(result["matchedEntries"], 2)
        self.assertEqual(result["matchedCompleted"], 1)
        self.assertEqual(result["coverage"], 0.5)
        self.assertEqual(result["dwellMaeSeconds"], 8)

    def test_missing_or_empty_denominator(self):
        empty = _score([], [("enter", 4, 0)])
        self.assertEqual(empty["falseEntries"], 1)
        self.assertIsNone(empty["coverage"])
        missed = _score([{"enter": 0, "exit": 20}])
        self.assertEqual(missed["missedEntries"], 1)
        self.assertEqual(missed["coverage"], 0)
        self.assertIsNone(missed["dwellMaeSeconds"])

    def test_unlabeled_areas_are_not_negative_examples(self):
        channel = {
            "camera": "a",
            "spanSeconds": 10,
            "summary": {"zones": [{"key": "z"}, {"key": "other"}]},
            "events": [{"key": "z", "kind": "enter", "at": 1}],
        }
        replay = {"channels": [channel, {**channel, "camera": "b", "events": []}]}
        zone = {"camera": "a", "key": "other", "visits": []}
        second = {"camera": "b", "key": "z", "visits": []}
        result = evaluate(replay, {"zones": [zone, second]})
        self.assertEqual([z["falseEntries"] for z in result["zones"]], [0, 0])
        for invalid in (
            [zone, zone],
            [{**zone, "camera": "c"}],
            [{**zone, "key": "x"}],
        ):
            with self.assertRaises(ValueError):
                evaluate(replay, {"zones": invalid})

    def test_truth_and_tolerance_validation(self):
        for start, end in [
            (-1, 1),
            (1, True),
            (1, 1),
            (12, 11),
            (20, 21),
            (21, None),
            ("0", 4),
            (float("inf"), None),
            (0, float("nan")),
        ]:
            with self.assertRaises(ValueError):
                _score([{"enter": start, "exit": end}])
        for invalid in (-1, float("nan"), float("inf")):
            with self.assertRaises(ValueError):
                _score([], tolerance=invalid)
        with self.assertRaises(ValueError):
            _score([{"enter": 1, "exit": 2, "name": "extra"}])
