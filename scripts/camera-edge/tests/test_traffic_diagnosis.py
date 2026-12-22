"""本机经营诊断回归。使用临时 A2 归属、P1 写入事务及只读端点，不接触运行中的设备。"""

import json
import sqlite3
import unittest
from contextlib import closing
from pathlib import Path
from tempfile import TemporaryDirectory

from tests.sharing_fixture import seconds, seed
from traffic import WINDOW, Event, SharingStore, SourceInvalid, Store, load_plan
from traffic.diagnosis import answer
from traffic.diagnosis_store import history
from traffic.sharing import answer as sharing_answer

_START = 1_767_542_400  # 北京时间 2026 年 1 月 5 日周一零点。
_WEEK = 7 * 86400
_OWNER = "demo-merchant"
_SHOP = "shop_a"


class DiagnosisTests(unittest.TestCase):
    """从经营门店、计量仓储到历史投影的完整授权与统计口径检查。"""

    def setUp(self) -> None:
        """准备本账号私有的临时组织、经营门店、来源与客流库。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.store = SharingStore(self.root / "traffic.json", self.root / "traffic.sqlite",
                                  self.root / "monitor.sqlite", self.root / "shops.sqlite", "https://a.test")
        seed(self.root, _START - _WEEK)

    def request(self, **changes: object) -> bytes:
        """按正式请求字段构造本机消息。

        :param changes: 覆盖默认测试范围或权限。
        :returns: 一条 UTF-8 查询。
        """
        return json.dumps({"op": "diagnosis", "owner": _OWNER, "shop": _SHOP, "doors": ["main"],
                           "start": _START, "end": _START + 2 * WINDOW, **changes}).encode()

    def test_history_is_not_shared(self) -> None:
        """互联入口拒绝诊断历史，诊断入口拒绝互联操作、越权和越界窗口。"""
        denied = {"error": "source_invalid"}
        self.assertEqual(sharing_answer(self.store, self.request()), denied)
        for change in ({"op": "sources"}, {"shop": "another"}, {"owner": "another"}, {"doors": ["other"]},
                       {"doors": ["main", "main"]}, {"unsafe": "raw"}, {"end": _START + _WEEK + 1},
                       {"start": _START + 3 * WINDOW}, {"end": 10**12}):
            self.assertEqual(answer(self.store, self.request(**change)), denied)
        rows = history(self.store, _OWNER, _SHOP, set(), {"current": (_START, _START + WINDOW)})
        self.assertEqual([row["kind"] for row in rows], ["view"])

    def test_zero_missing_and_replacement(self) -> None:
        """无有效秒、未交付、有效零进店与迟到确认后的最高修订在同期对照中可区分。"""
        seconds(self.root, _START - _WEEK, _START - _WEEK + WINDOW, valid=0)
        seconds(self.root, _START, _START + WINDOW)
        periods = {"previous": (_START - _WEEK, _START - _WEEK + 2 * WINDOW),
                   "current": (_START, _START + WINDOW + 15)}
        before = history(self.store, _OWNER, _SHOP, {"main"}, periods)
        previous, current = [row for row in before if row["kind"] == "door"]
        self.assertEqual(previous["revisions"], [WINDOW, 0])
        self.assertEqual((previous["in"], previous["valid_seconds"]), (None, 0))
        self.assertEqual((current["in"], current["end"]), (0, _START + WINDOW))
        plan = load_plan(self.store.config)
        channel = plan.channels["front"]
        with Store(self.store.traffic, plan.shop, plan.gateway) as writer:
            writer.write(channel.key, channel.version, _START + WINDOW, "later", channel.kinds,
                         valid=1, supplied=True,
                         events=[Event("main", "in", _START + 298), Event("main", "out", _START + 297),
                                 Event("main", "uncertain", _START + 299)])
            after = history(self.store, _OWNER, _SHOP, {"main"}, periods)
        latest = next(row for row in after if row["period"] == "current" and row["kind"] == "door")
        self.assertEqual(latest["revisions"], [WINDOW + 1])
        self.assertEqual((latest["in"], latest["out"], latest["uncertain"]), (1, 1, 1))
        self.assertEqual(history(self.store, _OWNER, _SHOP, {"main"}, periods), after)

    def test_zone_without_door_and_weighted_occupancy(self) -> None:
        """未标门线时按有效秒加权区域人数，分开统计完整停留和截断。"""
        data = json.loads(self.store.config.read_text())
        config = data["channels"][0]
        del config["door"]
        config["revision"] += 1
        config["zones"] = [{"key": "queue", "polygon": [[0, 0], [0, 1], [1, 1], [1, 0]]}]
        self.store.config.write_text(json.dumps(data))
        plan = load_plan(self.store.config)
        channel = plan.channels["front"]
        with Store(self.store.traffic, plan.shop, plan.gateway) as writer:
            writer.bind(channel.key, channel.revision, channel.fingerprint, _START - 1)
            for second in range(_START, _START + 2 * WINDOW):
                valid, people = (1., 2) if second < _START + WINDOW else (.5, 5)
                events = ([Event("queue", "enter", second), Event("queue", "dwell", second, 12)]
                          if second >= _START + 2 * WINDOW - 10 else [])
                if second == _START + 2 * WINDOW - 1:
                    events.extend([Event("queue", "right", second), Event("view-front", "visible", second, 5)])
                writer.write(channel.key, channel.version, second, str(second), channel.kinds, valid=valid,
                             supplied=True, person_seconds={"queue": people * valid}, peak={"queue": people},
                             events=events)
        rows = history(self.store, _OWNER, _SHOP, set(), {"current": (_START, _START + 2 * WINDOW)})
        view, zone = rows
        self.assertEqual(self.store.sources(_OWNER), [])
        self.assertEqual((view["visible_count"], view["dwell_count"]), (1, None))
        self.assertEqual((zone["valid_seconds"], zone["person_seconds"], zone["average"], zone["peak"]),
                         (450, 1350, 3, 5))
        self.assertEqual((zone["enter"], zone["dwell_count"], zone["dwell_seconds"], zone["right"]), (10, 10, 120, 1))
        self.assertEqual((zone["p50_upper"], zone["p90_upper"]), (15, 15))
        self.assertEqual(zone["histogram"], [0] * 4 + [10] + [0] * 13)
        self.assertEqual(answer(self.store, self.request()), {"error": "source_invalid"})

    def test_uncommitted_revision(self) -> None:
        """并发写入的修订只在 WAL 提交后可见，读端不持有写事务。"""
        seconds(self.root, _START, _START + WINDOW)
        periods = {"current": (_START, _START + WINDOW)}
        original = history(self.store, _OWNER, _SHOP, {"main"}, periods)
        with closing(sqlite3.connect(self.store.traffic)) as writer, writer:
            writer.execute("UPDATE buckets SET revision=revision+1, "
                           "body=json_set(body,'$.revision',revision+1,'$.counts.in',1) WHERE key='main'")
            self.assertEqual(history(self.store, _OWNER, _SHOP, {"main"}, periods), original)
        current = history(self.store, _OWNER, _SHOP, {"main"}, periods)
        row = next(row for row in current if row["kind"] == "door")
        self.assertEqual((row["in"], row["revisions"]), (1, [WINDOW + 1]))

    def test_incomplete_and_corrupt(self) -> None:
        """已过自然时间但尚未结算完成、断段、正文修订不符均不得交付观测。"""
        seconds(self.root, _START, _START + 10)
        seconds(self.root, _START + 20, _START + WINDOW + 1)
        periods = {"current": (_START, _START + 2 * WINDOW)}
        for row in history(self.store, _OWNER, _SHOP, {"main"}, periods):
            self.assertEqual(row["revisions"], [0, 0])
            self.assertEqual(row["valid_seconds"], 0)
        with closing(sqlite3.connect(self.store.traffic)) as db, db:
            db.execute("UPDATE buckets SET revision=revision+1")
        self.assertEqual(answer(self.store, self.request()), {"error": "unavailable"})

    def test_revoked_before_delivery(self) -> None:
        """在读取事务和交付之间撤销真实监控绑定，复核时拒绝输出。"""
        with (self.assertRaises(SourceInvalid), self.store.observations(_OWNER, _SHOP),
              closing(sqlite3.connect(self.store.access)) as db, db):
            db.execute("DELETE FROM monitor_bindings")
        self.assertEqual(answer(self.store, self.request()), {"error": "source_invalid"})
