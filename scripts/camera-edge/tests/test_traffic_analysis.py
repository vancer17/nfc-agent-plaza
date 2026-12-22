"""同帧预览隔离验收。只用合成图、临时私有目录和内存中的匿名框。"""

import io
import socket
import time
import unittest
from dataclasses import replace
from fractions import Fraction
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event
from unittest.mock import Mock, patch

if find_spec("trackers") is None:
    raise unittest.SkipTest("同帧分析验收需要客流 CPU 环境")

from camera_edge.config import _publish
from camera_edge.decoder import HEIGHT, MAX_AGE_NS, WIDTH
from camera_edge.operations import _revision
from traffic import Detector, mask
from traffic.analysis import LiveAnalysis, _decode, read_analysis, serve_analysis
from traffic.config import parse_plan
from traffic.engine import Engine
from traffic.frames import Sample
from traffic.live import LiveHeat
from traffic.service import _Slot, _sync_analysis
from traffic.store import Store
from traffic.types import Track

_IMAGE = b"\xab" * (HEIGHT * WIDTH * 3)  # 非零的合成 BGR 图，便于验证遮挡。
_BOX = Track(9527, (136., 80., 272., 160.), .5)  # 归一化后为左上四分之一到中心。
_PTS = Fraction(90001, 90000)  # 非零且非整数，不能用跟踪器相对时间替代。


class AnalysisTests(unittest.TestCase):
    """验证机位与来源隔离、统计一致性、无订阅无留图以及暂停边界。"""

    def setUp(self) -> None:
        """每项测试拥有独立的授权计划，不要求开通热力图。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.start = int(time.time()) - 30
        self.plan = parse_plan({
            "shop": "sample", "gateway": "local", "start": self.start, "end": self.start + 600,
            "channels": [{"id": key, "authorized": True, "source_id": "cam-" + key, "size": [1280, 720],
                          "revision": 1, "exclude": [[[0, 0], [.2, 0], [.2, 1], [0, 1]]]} for key in "ab"],
        })
        self.live = LiveAnalysis(self.plan, home=self.root)
        self.masked = mask(self.plan.channels["a"], _IMAGE)
        self.allowed = Event()
        self.allowed.set()

    def _sample(self, tick: int = 0) -> Sample:
        """从同一时钟锚点产生实时收帧时刻，固定源时间步长 200 ms。

        :param tick: 从零开始的样本序号。
        :returns: 带实际收帧单调时刻的合成图像。
        """
        return Sample("a", "first", tick + 1, _PTS + Fraction(tick, 5), self.start + tick / 5,
                      time.monotonic_ns(), pixels=_IMAGE)

    def test_matching_frame_and_privacy(self) -> None:
        """同次检测的 BGR 与游标原样到达，只得到可见且与遮挡不相交的框。"""
        path = self.root / "traffic-analysis.sock"
        with serve_analysis(self.root, self.live, self.allowed.is_set):
            self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            self.live.publish(self._sample(), self.masked, [_BOX])
            self.assertFalse(self.live._leases)
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "first"))
            sample = self._sample(1)
            self.live.publish(sample, self.masked, [
                _BOX, replace(_BOX, local_id=-1), replace(_BOX, score=.499),
                replace(_BOX, box=(90., 50., 242., 250.)), replace(_BOX, box=(1., 5., 100., 190.)),
            ])
            item = read_analysis(self.root, self.plan, "a", "first")
            assert item is not None
            self.assertEqual(item.frame, replace(sample, pixels=self.masked))
            self.assertEqual((item.frame.cursor, item.frame.pts), ("first.2", _PTS + Fraction(1, 5)))
            self.assertEqual(item.frame.pixels[:3], b"\0\0\0")
            self.assertEqual(item.frame.pixels[-3:], _IMAGE[-3:])
            self.assertEqual(item.boxes, ((.25, .25, .5, .5, 9528),))
            self.assertNotIn("boxes", repr(item))
            self.assertIsNone(read_analysis(self.root, self.plan, "b", "first"))
            self.live.publish(self._sample(2), self.masked, [])
            empty = read_analysis(self.root, self.plan, "a", "first")
            assert empty is not None
            self.assertEqual((empty.frame.cursor, empty.boxes), ("first.3", ()))
        self.assertFalse(path.exists())
        self.assertFalse(self.live._leases)

    def test_metadata_expiration_and_cut(self) -> None:
        """原帧率只传框，改为分析画面需等下一帧。断流、过期或关闭都不会回显旧图。"""
        with serve_analysis(self.root, self.live, self.allowed.is_set):
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "first", image=False))
            self.live.publish(self._sample(), self.masked, [_BOX])
            result = read_analysis(self.root, self.plan, "a", "first", image=False)
            assert result is not None
            self.assertEqual((result.frame.pixels, result.frame.pts), (b"", _PTS))
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "first"))
            self.live.publish(self._sample(1), self.masked, [_BOX])
            bare = read_analysis(self.root, self.plan, "a", "first", image=False)
            assert bare is not None
            self.assertEqual(bare.frame.pixels, b"")
            self.live.cut("a")
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "first"))
            sample = self._sample(2)
            self.live.publish(sample, self.masked, [_BOX])
            with patch("time.monotonic_ns", return_value=sample.received + MAX_AGE_NS + 1):
                self.live.expire()
                self.assertIsNone(read_analysis(self.root, self.plan, "a", "first"))
            with patch("time.monotonic_ns", return_value=sample.received + 3_000_000_000):
                self.live.expire()
            self.assertFalse(self.live._leases)

    def test_measured_ids_and_visibility(self) -> None:
        """编号只从当前轨迹派生。乱序、弱观测、空场和隐私遮挡均不会生成补框。"""
        self.assertIsNone(self.live.read("a", "first", False))
        other = Track(174, (300., 100., 350., 300.), .85)
        for index, (tracks, numbers) in enumerate((
                ([_BOX, other], [9528, 175]), ([other, _BOX], [175, 9528]),
                ([replace(_BOX, score=.49)], [9528]), ([_BOX], [9528]), ([], []),
                ([replace(_BOX, box=(90., 50., 242., 250.))], []),
                ([replace(_BOX, local_id=999998)], [999999]), ([replace(_BOX, local_id=999999)], []))):
            self.live.publish(self._sample(index), self.masked, tracks)
            for _ in range(2):
                item = self.live.read("a", "first", False)
                assert item is not None
                self.assertEqual([b[4] for b in item.boxes], numbers)
        counts = self.live.take_metrics()["a"]
        self.assertEqual((counts["weak_shown"], counts["excluded"], counts["id_overflow"]), (1, 1, 1))
        self.live.cut("a")
        self.assertIsNone(self.live.read("a", "first", False))

    def test_strong_weak_empty_and_segment_protocol(self) -> None:
        """真实Unix协议保留弱框证据和源PTS；空观测不补框，截断后不能继承旧身份代次。"""
        with serve_analysis(self.root, self.live, self.allowed.is_set):
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "first", image=False))
            segments = []
            for i, score in enumerate((.9, .3)):
                sample = self._sample(i)
                self.live.publish(sample, self.masked, [replace(_BOX, score=score)])
                item = read_analysis(self.root, self.plan, "a", "first", image=False)
                assert item is not None and item.tracking is not None
                self.assertEqual(item.tracking["source"], {"num": str(sample.pts.numerator), "den": sample.pts.denominator})
                self.assertEqual(item.tracking["observations"], [{"id": 9528, "evidence": "strong" if i == 0 else "weak"}])
                self.assertEqual(len(item.boxes), 1)
                segments.append(item.tracking["segment"])
            self.assertEqual(*segments)
            self.live.publish(self._sample(2), self.masked, [])
            empty = read_analysis(self.root, self.plan, "a", "first", image=False)
            assert empty is not None and empty.tracking is not None
            self.assertEqual((empty.boxes, empty.tracking["observations"]), ((), []))
            self.live.cut("a")
            self.live.publish(self._sample(3), self.masked, [_BOX])
            again = read_analysis(self.root, self.plan, "a", "first", image=False)
            assert again is not None and again.tracking is not None
            self.assertNotEqual(again.tracking["segment"], segments[0])

    def test_protocol_rejects_partial_v2_and_unknown_fields(self) -> None:
        """新版字段不可被旧式解析静默忽略，且每条证据必须对应本帧的框。"""
        sample = self._sample()
        header: dict[str, object] = {"scope": {}, "seq": sample.seq, "num": sample.pts.numerator,
                                     "den": sample.pts.denominator, "utc": sample.utc, "received": sample.received,
                                     "boxes": [[.25, .25, .5, .5, 9528]]}
        with self.assertRaises(ValueError):
            _decode(self.plan, "a", "first", header, b"")
        tracking = {"segment": "run:1", "source": {"num": str(sample.pts.numerator), "den": sample.pts.denominator},
                    "observations": [{"id": 9528, "evidence": "weak"}]}
        valid = {**header, "analysisVersion": 2, "tracking": tracking}
        self.assertIsNotNone(_decode(self.plan, "a", "first", valid, b""))
        for fields in ({"analysisVersion": 3, "tracking": tracking}, {"analysisVersion": 2}, {"tracking": tracking},
                       {"analysisVersion": None}, {"unknown": 1},
                       {"analysisVersion": 2, "tracking": {**tracking, "observations": []}}):
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                _decode(self.plan, "a", "first", {**header, **fields}, b"")

    def test_new_publication_while_rechecking_policy(self) -> None:
        """实际修订复核期间发生覆盖时只交付同租约最新帧，截断后绝不重取。"""
        for cut in (False, True):
            with self.subTest(cut=cut):
                self._replace_inflight(cut)

    def _replace_inflight(self, cut: bool) -> None:
        """检查策略复核前后出现发布竞争时对同租约和跨租约的处理。

        :param cut: 是否在第二次发布前截断机位。
        """
        live = LiveAnalysis(replace(self.plan, end=None), home=self.root)
        live.set_analysis("a", True, _revision(self.root, "a"))
        self.assertIsNone(live.read("a", "first", True))
        live.publish(self._sample(), self.masked, [_BOX])
        calls = 0

        def revision(home: Path, key: str) -> str:
            """在第二次读取真实策略之前插入一次新帧发布。

            :param home: 临时策略目录。
            :param key: 机位。
            :returns: 当前操作修订。
            """
            nonlocal calls
            calls += 1
            if calls == 2:
                if cut:
                    live.cut(key)
                live.publish(self._sample(1), self.masked, [])
            return _revision(home, key)

        with patch("traffic.analysis._revision", revision):
            frame = live.read("a", "first", True)
        if cut:
            self.assertIsNone(frame)
        else:
            assert frame is not None
            self.assertEqual((frame.frame.seq, frame.boxes), (2, ()))
            self.assertEqual(live.take_metrics()["a"]["read_replaced"], 1)

    def test_epoch_plan_and_revocation(self) -> None:
        """旧请求不能取到换源后的框，错误版本、计划和撤权均禁止读取。"""
        with serve_analysis(self.root, self.live, self.allowed.is_set):
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "first"))
            self.live.publish(self._sample(), self.masked, [_BOX])
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "second"))
            self.live.publish(self._sample(1), self.masked, [_BOX])
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "second"))
            self.live.publish(replace(self._sample(2), epoch="second"), self.masked, [_BOX])
            self.assertIsNotNone(read_analysis(self.root, self.plan, "a", "second"))
            changed = replace(self.plan.channels["a"], revision=2)
            for other in (replace(self.plan, channels={"a": changed}), replace(self.plan, shop="other"),
                          replace(self.plan, gateway="other"), replace(self.plan, start=self.start - 1)):
                with self.assertRaises(PermissionError):
                    read_analysis(self.root, other, "a", "second")
            self.allowed.clear()
            with self.assertRaises(PermissionError):
                read_analysis(self.root, self.plan, "a", "second")

    def test_pause_between_polls(self) -> None:
        """长期机位在两次策略同步间暂停并恢复，仍须清空旧观测和订阅。"""
        plan = replace(self.plan, end=None)
        live = LiveAnalysis(plan, home=self.root)
        heat = LiveHeat(plan, self.start, home=self.root)
        slots = [_Slot(plan.channels["a"], "")]
        path = self.root / "a.operation.json"
        with (Store(self.root / "test.sqlite", plan.shop, plan.gateway) as store,
              serve_analysis(self.root, live, self.allowed.is_set)):
            engine = Engine(plan, store, live=heat, analysis=live)
            with self.assertRaises(BlockingIOError):
                read_analysis(self.root, plan, "a", "first")
            _sync_analysis(self.root, slots, engine, heat, time.time())
            self.assertIsNone(read_analysis(self.root, plan, "a", "first"))
            live.publish(self._sample(), self.masked, [_BOX])
            self.assertIsNotNone(read_analysis(self.root, plan, "a", "first"))
            for enabled in (False, True):
                _publish(path, {"enabled": True, "analyze": enabled, "restart": ""}, True)
                with self.assertRaises(BlockingIOError):
                    read_analysis(self.root, plan, "a", "first")
            _sync_analysis(self.root, slots, engine, heat, time.time())
            self.assertIsNone(read_analysis(self.root, plan, "a", "first"))
            _publish(path, {"enabled": False, "analyze": True, "restart": ""}, True)
            _sync_analysis(self.root, slots, engine, heat, time.time())
            with self.assertRaises(BlockingIOError):
                read_analysis(self.root, plan, "a", "first")

    def test_real_tracker_keeps_statistics(self) -> None:
        """重复查询不触发再次检测。固定框经实际 ByteTrack 处理，预览开关不改变逐秒统计。"""
        audits = []
        native = b"\xab" * (1280 * 720 * 3)
        for enabled in (False, True):
            detector = Mock(spec=Detector)
            audit = io.StringIO()
            with (Store(self.root / f"{enabled}.sqlite", self.plan.shop, self.plan.gateway) as store,
                  serve_analysis(self.root, self.live, self.allowed.is_set)):
                engine = Engine(self.plan, store, detector, audit, analysis=self.live)
                if enabled:
                    self.assertIsNone(read_analysis(self.root, self.plan, "a", "first"))
                for i in range(15):
                    sample = replace(self._sample(i), native=True, pixels=native)
                    detector.detect.return_value = [(*_BOX.box, .49 if i in (6, 7) else .95)]
                    engine.push(sample)
                    if enabled:
                        for _ in range(2):
                            item = read_analysis(self.root, self.plan, "a", "first")
                            assert item is not None
                            self.assertEqual(item.frame.pixels, self.masked)
                            self.assertFalse(item.frame.native)
                            self.assertEqual((item.frame.cursor, item.frame.pts), (sample.cursor, sample.pts))
                            expected = () if i == 0 else ((.25, .25, .5, .5, 1),)
                            self.assertEqual(item.boxes, expected)
                            if i in (6, 7):
                                assert item.tracking is not None
                                self.assertEqual(item.tracking["observations"], [{"id": 1, "evidence": "weak"}])
                self.assertEqual(self.live.take_metrics().get("a", {}).get("weak_shown", 0), 2 if enabled else 0)
                engine.push(replace(self._sample(15), degraded=True))
                self.assertEqual(detector.detect.call_count, 15)
                self.assertEqual(detector.detect.call_args.kwargs, {"size": (1280, 720)})
                self.assertEqual(detector.detect.call_args.args[0], mask(self.plan.channels["a"], native, native=True))
                self.assertIsNone(read_analysis(self.root, self.plan, "a", "first"))
                engine.finish(self.start + 4)
                audits.append(audit.getvalue())
        self.assertIn('"count": 1.0', audits[0])
        self.assertEqual(audits[0], audits[1])

    def test_stalled_reader_does_not_block_observations(self) -> None:
        """故意停在半条请求，生产端仍可写入最新观测，超时后下一连接能正常读取。"""
        with (serve_analysis(self.root, self.live, self.allowed.is_set),
              socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as stalled):
            self.assertIsNone(read_analysis(self.root, self.plan, "a", "first"))
            stalled.connect(str(self.root / "traffic-analysis.sock"))
            stalled.sendall(b"{")
            for i in range(10):
                self.live.publish(self._sample(i), self.masked, [_BOX])
            item = read_analysis(self.root, self.plan, "a", "first")
            assert item is not None
            self.assertEqual(item.frame.cursor, "first.10")
