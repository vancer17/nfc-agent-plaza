"""经营诊断离线集成测试。固定检测序列走实际 ByteTrack、门店规则和 SQLite，不读取现场数据。"""

import io
import json
import os
import subprocess
import unittest
from fractions import Fraction
from hashlib import sha256
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

from traffic.config import Plan, parse_plan
from traffic.store import Store

if find_spec("trackers") is None:
    raise unittest.SkipTest("单独安装客流 CPU 运行时后执行跟踪与视频回放验收")

from traffic import ByteTracker, mask
from traffic.engine import Engine
from traffic.frames import Sample, replay, synthetic
from traffic.validation import score

_START = 1799999997  # 第一个桶只剩三秒，专测延迟确认归属。
_LEFT = [[0, 0], [.5, 0], [.5, 1], [0, 1]]
_RIGHT = [[.5, 0], [1, 0], [1, 1], [.5, 1]]
_GATE = {"key": "main", "line": [[.5, 0], [.5, 1]], "outside": _LEFT, "inside": _RIGHT}
_ROUTE = {"from": "a", "to": "b", "verified": True, "exit": [.8, 0, 1, 1], "entry": [0, 0, .2, 1],
          "travel_s": [.5, 2], "offset_s": [0, 0], "uncertainty_s": [.05, .05]}


def _camera(key: str, **extra: object) -> dict[str, object]:
    """合成完整行人场景显式核准全画幅脚点；未知位置用例须覆盖为空。"""
    return {"id": key, "source_id": "cam-" + key, "size": [1280, 720],
            "authorized": True, "revision": 1,
            "position_regions": [[[0, 0], [1, 0], [1, 1], [0, 1]]], **extra}


def _plan(*channels: dict[str, object], duration: int = 12, **extra: object) -> Plan:
    """固定 UTC 窗口，不用实际观测长度推导测试分母。"""
    return parse_plan({"shop": "demo", "gateway": "local", "start": _START, "end": _START + duration,
                       "channels": list(channels), **extra})


def _frame(tick: int, x: int | None = None, key: str = "a", epoch: str = "first") -> Sample:
    """5 fps 像素框序列，不指定位置时为空场。"""
    return Sample(key, epoch, tick + 1, Fraction(tick, 5), _START + tick / 5,
                  boxes=() if x is None else ((x - 36., 50., x + 36., 250., .95),))


class PipelineTest(unittest.TestCase):
    """通过检测、规则、仓储与验收输出的共同边界验证业务。"""

    def setUp(self) -> None:
        """每个场景有独立真实数据库。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.store = Store(self.root / "test.sqlite", "demo", "local")
        self.addCleanup(self.store.close)

    def test_cross_bucket(self) -> None:
        """最后一帧进门、下一秒才确认，计数在前桶，完整停留在后桶。"""
        plan = _plan(_camera("a", door=_GATE, zones=[{"key": "seat", "polygon": _RIGHT}]))
        log = io.StringIO()
        engine = Engine(plan, self.store, audit=log)
        for tick in range(60):
            engine.push(_frame(tick, 135 + min(tick, 30, 59 - tick) * 10))
        engine.finish(plan.scheduled_end())
        first, seat, view, last, completed, tail = self.store.rows(plan.start, plan.scheduled_end())
        self.assertEqual((first["in"], first["out"], last["in"], last["out"]), (1, 0, 0, 1))
        self.assertEqual((seat["enter"], completed["enter"], completed["dwell_count"]), (1, 0, 1))
        self.assertAlmostEqual(float(str(completed["dwell_seconds"])), 6.4, places=5)
        self.assertAlmostEqual(float(str(tail["visible_seconds"])), 11.6, places=5)
        self.assertTrue(view["in"] is None and view["dwell_count"] is None)
        self.assertNotIn("tracker", log.getvalue())
        rows = [json.loads(line) for line in log.getvalue().splitlines()]
        windows: list[dict[str, object]] = [{"key": key, "kind": kind, "start": plan.start, "end": plan.scheduled_end()}
                   for key, kind in plan.channels["a"].kinds.items()]
        self.assertTrue(score(windows, rows, rows))

    def test_failure_at_boundary(self) -> None:
        """下一秒推理失败，上一秒的末观测后不得外推 200 毫秒。"""
        plan = _plan(_camera("a"), duration=2)
        engine = Engine(plan, self.store)
        for tick in range(5):
            engine.push(_frame(tick, 200))
        with self.assertLogs("traffic.engine", level="ERROR"):
            engine.push(Sample("a", "first", 6, Fraction(1), _START + 1))
        engine.finish(plan.scheduled_end())
        row, = self.store.rows(plan.start, plan.scheduled_end())
        self.assertAlmostEqual(float(str(row["valid_seconds"])), .8, places=5)
        self.assertAlmostEqual(float(str(row["person_seconds"])), .6, places=5)
        self.assertEqual(row["right"], 1)

    def test_incomplete_tail(self) -> None:
        """尾秒仅一帧，无效尾段不能吞掉之前的可见片段。"""
        plan = _plan(_camera("a"), duration=2)
        engine = Engine(plan, self.store)
        for tick in range(6):
            engine.push(_frame(tick, 200))
        engine.finish(plan.scheduled_end())
        row, = self.store.rows(plan.start, plan.scheduled_end())
        self.assertAlmostEqual(float(str(row["visible_seconds"])), .6, places=5)
        self.assertEqual(row["visible_count"], 1)

    def test_unknown_gap_and_restart(self) -> None:
        """整桶空窗保留为缺测，重放已提交序号不重复计量。"""
        plan = _plan(_camera("a"), duration=605)
        engine = Engine(plan, self.store)
        for tick in range(10):
            engine.push(_frame(tick, 100))
        engine.finish(_START + 2)
        resumed = Engine(plan, self.store)
        for tick in range(10):
            resumed.push(_frame(tick, 100))
        for tick in range(3015, 3025):
            resumed.push(_frame(tick, 100, epoch="second"))
        resumed.finish(plan.scheduled_end())
        rows = self.store.rows(plan.start, plan.scheduled_end())
        self.assertEqual(sum(row["planned_seconds"] for row in rows), 605)
        self.assertEqual([row["average"] for row in rows[1:3]], [None, None])
        self.assertEqual(sum(row["visible_count"] or 0 for row in rows), 2)
        self.assertEqual(self.store.resume("a"), (plan.scheduled_end() - 1, "second.3025"))

    def test_heat_tracks_accepted_seconds_across_restart(self) -> None:
        """真实 ByteTrack 的人秒与热度同步。重放和跨代换位不能补计位置或虚构经过。"""
        plan = _plan(_camera("a", heatmap=True))
        c = plan.channels["a"]
        engine = Engine(plan, self.store)
        for tick in range(10):
            engine.push(_frame(tick, 100))
        engine.finish(_START + 2)
        resumed = Engine(plan, self.store)
        for tick in range(10):
            resumed.push(_frame(tick, 100))
        for tick in range(20, 40):
            resumed.push(_frame(tick, 400, epoch="second"))
        resumed.finish(plan.scheduled_end())
        expected = sum((float(str(r["person_seconds"])) for r in self.store.rows(plan.start, plan.scheduled_end())), 0.)
        windows = [(_START, _START + 303)]
        path = self.root / "test.sqlite"
        _, dwell = Store.heat_windows(path, plan.shop, plan.gateway, c.key, c.revision,
                                      c.fingerprint, windows, passages=False)[0]
        self.assertEqual(len(dwell), 2)
        self.assertAlmostEqual(sum(dwell.values()), expected)
        _, counts = Store.heat_windows(path, plan.shop, plan.gateway, c.key, c.revision,
                                       c.fingerprint, windows, passages=True)[0]
        self.assertEqual(counts, {})

    def test_heat_exclude_preserves_preview_and_traffic(self) -> None:
        """热度排除区中的行走仍正常预览和统计区域人秒，但不贡献停留热度或经过次数。"""
        plan = _plan(_camera("a", heatmap=True, heat_exclude=[_LEFT],
                             zones=[{"key": "left", "polygon": _LEFT}]), duration=3)
        c = plan.channels["a"]
        pixels = bytes([125]) * (544 * 320 * 3)
        self.assertEqual(mask(c, pixels), pixels)
        engine = Engine(plan, self.store)
        for tick in range(15):
            engine.push(_frame(tick, 100 + 8 * tick))
        engine.finish(plan.scheduled_end())
        left, view = self.store.rows(plan.start, plan.scheduled_end())
        self.assertGreater(float(str(left["person_seconds"])), 2)
        self.assertEqual(left["person_seconds"], view["person_seconds"])
        for passages in (False, True):
            valid, cells = Store.heat_windows(self.root / "test.sqlite", plan.shop, plan.gateway,
                                              c.key, c.revision, c.fingerprint,
                                              [(_START, plan.scheduled_end())], passages=passages)[0]
            self.assertGreater(valid, 2)
            self.assertEqual(cells, {})

    def test_local_budget_keeps_supply_separate(self) -> None:
        """本机分析保护不将已交付数据误记为上游断流。"""
        plan = _plan(_camera("a"), duration=1)
        engine = Engine(plan, self.store)
        for tick in range(5):
            engine.push(_frame(tick), overloaded=True)
        engine.finish(plan.scheduled_end())
        row, = self.store.rows(plan.start, plan.scheduled_end())
        self.assertEqual((row["supplied_seconds"], row["valid_seconds"], row["average"]), (1, 0, None))

    def test_low_confidence_and_mask(self) -> None:
        """低分框不会建轨，已确认轨迹可二次关联，遮蔽先于分析和显示。"""
        c = _plan(_camera("a", exclude=[_LEFT])).channels["a"]
        image = mask(c, bytes([125]) * (544 * 320 * 3))
        self.assertEqual((image[120], image[-1]), (0, 125))
        tracker = ByteTracker(c)
        found = []
        for tick, conf in enumerate([.2, .3, .9, .95, .23]):
            tracks = tracker.update(tick / 5, [(50., 0., 100., 100., .97), (310., 0., 370., 200., conf)])
            found.append([track.local_id for track in tracks])
        self.assertEqual(found[:2], [[], []])
        self.assertEqual(len(found[3]), 1)
        self.assertEqual(found[3], found[4])

    def test_optional_link_does_not_change_base(self) -> None:
        """同一组实跟踪序列开启或关闭短期交接，主指标完全一致。"""
        baseline: list[dict[str, object]] = []
        for enabled in [False, True]:
            plan = _plan(_camera("a"), _camera("b"), association=_ROUTE if enabled else None)
            with Store(self.root / f"trial-{enabled}.db", "demo", "local") as store:
                log = io.StringIO()
                engine = Engine(plan, store, audit=log)
                for t in range(60):
                    engine.push(_frame(t, 375 + t * 12 if t < 10 else None))
                    engine.push(_frame(t, 50 + (t-14) * 12 if 14 <= t < 27 else None, "b"))
                engine.finish(plan.scheduled_end())
                stats = engine.status()
                if enabled:
                    link = stats["association"]
                    if not isinstance(link, dict):
                        self.fail("缺少交接统计")
                    self.assertEqual(link["accepted"], 1)
                    events = [json.loads(line) for line in log.getvalue().splitlines()]
                    matches = [event for event in events if event["kind"] == "link"]
                    self.assertEqual(matches, [{"kind": "link", "at": _START + 1.8, "key": "link.a.b",
                                                 "case": "from-1800-1", "match": "to-3000-1"}])
                    self.assertEqual(store.rows(plan.start, plan.scheduled_end()), baseline)
                else:
                    self.assertIsNone(stats["association"])
                    baseline = store.rows(plan.start, plan.scheduled_end())

    def test_version_names_and_invalid_input(self) -> None:
        """展示改名和通道重排保持 ID，无法核实的来源和重复统计项拒绝。"""
        one = Engine(_plan(_camera("a"), _camera("b")), self.store)
        two = Engine(_plan(_camera("b"), _camera("a", label="收银")), self.store)
        self.assertEqual(one.streams["a"].meter.label, "区域 A")
        self.assertEqual(two.streams["b"].meter.label, "区域 B")
        self.assertEqual(two.streams["a"].meter.channel.kinds, {"view-a": "view"})
        for c in [_camera("a", authorized=False), _camera("a", revision=True), _camera("a", size=[])]:
            with self.assertRaises(ValueError):
                _plan(c)
        with self.assertRaises(ValueError):
            _plan(_camera("a", door=_GATE), _camera("b", door=_GATE))

    def test_revoke_in_flight(self) -> None:
        """撤回后在途的模型输出不进入统计及游标。"""
        engine = Engine(_plan(_camera("a")), self.store)
        with self.assertRaises(PermissionError):
            engine.push(_frame(0, 120), allowed=lambda: False)
        self.assertEqual(engine.streams["a"].meter.cursor, "")
        self.assertEqual(self.store.pending(), 0)

    def test_offline_inputs(self) -> None:
        """原始 20 fps MKV 保留源画幅和采样 PTS，逐行检测回放提供标准坐标。"""
        plan = _plan(_camera("a"), duration=2)
        path = self.root / "boxes.jsonl"
        path.write_text(json.dumps({"channel": "a", "ms": 0, "epoch": "sim", "seq": 1, "boxes": []}))
        self.assertEqual(next(synthetic(plan, path)).boxes, ())
        clip = self.root / "test.mkv"
        subprocess.run(["ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                        "color=blue:size=1280x720:rate=20", "-t", "2", "-threads", "1", "-c:v", "libx264",
                        str(clip)], check=True, timeout=15)
        doc = {"clips": [{"channel": "a", "source_id": "cam-a", "file": clip.name, "epoch": "sim",
                          "first_utc": _START, "sha256": sha256(clip.read_bytes()).hexdigest()}]}
        manifest = self.root / "manifest.json"
        manifest.write_text(json.dumps(doc))
        manifest.chmod(0o600)
        frames = list(replay(plan, manifest))
        self.assertEqual(len(frames), 10)
        self.assertTrue(all(f.native and not f.detail and len(f.pixels) == 1280 * 720 * 3 for f in frames))
        self.assertEqual([(f.seq, f.pts) for f in frames], [(i + 1, Fraction(i, 5)) for i in range(10)])
        self.assertAlmostEqual(frames[-1].utc, _START + 1.8)
        clip.write_bytes(b"modified")
        with self.assertRaises(ValueError):
            list(replay(plan, manifest))

    @unittest.skipUnless(os.environ.get("TRAFFIC_TEST_MODELS"), "需固定摘要的 0288 模型")
    def test_local_appearance_model(self) -> None:
        """真实 CPU 模型对合成纹理取样。缺少下游有效图像时不降级为纯时空接受。"""
        import numpy as np

        model = Path(os.environ["TRAFFIC_TEST_MODELS"]) / "person-reidentification-retail-0288.xml"
        route = {**_ROUTE, "appearance": {"model": str(model), "authorized": True,
                                           "threshold": .7, "margin": .05}}
        plan = _plan(_camera("a"), _camera("b"), association=route)
        crop = np.random.default_rng(7).integers(0, 256, (200, 72, 3), dtype=np.uint8)
        for blank in (False, True):
            with Store(self.root / f"case-{blank}.db", "demo", "local") as store:
                engine = Engine(plan, store)
                for tick in range(60):
                    for sample in (_frame(tick, 375 + tick * 12 if tick < 10 else None),
                                   _frame(tick, 50 + (tick-14) * 12 if 14 <= tick < 27 else None, "b")):
                        pixels = np.zeros((320, 544, 3), dtype=np.uint8)
                        if sample.boxes and (not blank or sample.channel == "a"):
                            left = int(sample.boxes[0][0])
                            pixels[50:250, left:left+72] = crop
                        engine.push(Sample(sample.channel, sample.epoch, sample.seq, sample.pts, sample.utc,
                                           pixels=pixels.tobytes(), boxes=sample.boxes))
                engine.finish(plan.scheduled_end())
                if not engine.association:
                    self.fail("未成功装载外观模型")
                stats = engine.association.report()
                self.assertEqual(stats["inference_errors"], 0)
                self.assertGreaterEqual(stats["samples"], 2)
                self.assertEqual((stats["accepted"], stats["unknown"]), (int(not blank), int(blank)))
