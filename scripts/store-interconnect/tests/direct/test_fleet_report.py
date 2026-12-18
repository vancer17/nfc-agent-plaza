"""M6 双端验收器的黑盒测试。

在空目录构造最小事件和资源证据，使用与实验启动器相同的隔离解释器。
这些用例验证回执约束，网络与真实恢复由独立的隔离实验验证。
"""

import json
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

_REPORT = Path(__file__).resolve().parents[1] / "m6_report.py"
_TIME = "2026-12-18T20:00:00.000+08:00"
_SECRET = "must-not-appear"
_Row = dict[str, str | int]


def _release(index: int, count: int, isolation: bool) -> _Row:
    """生成单客户端收尾证据，总部为零号。

    :param index: 客户端编号。
    :param count: 门店数。
    :param isolation: 是否加入一组异常投递证据。
    """
    aggregate = not index and count > 8
    injecting = isolation and index == 1
    target = isolation and not index
    normal = 2 if index else count * 2
    sent = normal + (4 if injecting else 0)
    received = normal + (4 if target else 0)
    return {
        "event": "fleet_release",
        "index": index,
        "released": True,
        "sent_bytes": sent * 100,
        "received_bytes": received * 100,
        "mqtt_sent_bytes": sent * 120,
        "mqtt_received_bytes": received * 120,
        "sent_count": sent,
        "received_count": received,
        "invalid": int(target),
        "rejected": 2 * int(target),
        "duplicates": int(target),
        "peak_subscriptions": (3 if injecting else 1) if index else min(count, 9),
        "expands": int(aggregate),
        "narrows": int(aggregate),
        "minutes": 1,
        "connected_ms": 5000,
        "peak_publish": min(sent, 8),
    }


def _rows(side: str, count: int, isolation: bool) -> list[_Row]:
    """门店各自就绪并释放，总部按优先级调度，释放后查询和完成事件交错。

    :param side: A 为门店集合，B 为总部。
    :param count: 试验门店数。
    :param isolation: 是否构造隔离场景。
    """
    hq = side == "B"
    rows: list[_Row] = [
        {
            "event": "fleet_start",
            "stores": count,
            "clients": 1 if hq else count,
            "setup_ms": 100,
        }
    ]
    for i in range(1, count + 1):
        order = i % count + 1 if hq else 1
        rows.append(
            {
                "event": "fleet_ready",
                "index": i,
                "session": f"{i:016x}",
                "leader": hq,
                "path": "v6:host-host",
                "video_tracks": 0,
                "wait_ms": (order - 1) * 10,
                "ready_ms": 200 + order * 10,
                "order": order,
                "active": min(order, 2),
            }
        )
        if not hq:
            rows.append(_release(i, count, isolation))
    if hq:
        rows.append(_release(0, count, isolation))
    rows.append({"event": "fleet_released", "elapsed_ms": 5100})
    for i in range(1, count + 1):
        if hq:
            rows.append(
                {
                    "event": "control_query",
                    "seq": i,
                    "sample": 12,
                    "latency_us": i * 100,
                }
            )
        rows.append({"event": "fleet_complete", "index": i, "session": f"{i:016x}"})
    return [dict(row, time=_TIME, side=side) for row in rows]


class FleetReportTests(unittest.TestCase):
    """验证成功摘要、失败退出码和敏感输入隔离。"""

    def setUp(self) -> None:
        """为每项测试准备独立的匿名资源计数。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        for side in "AB":
            (self.root / f"{side}.resources.json").write_text(
                json.dumps(
                    {
                        "wall_ms": 5500,
                        "user_ms": 300,
                        "system_ms": 200,
                        "max_rss_kib": 4096,
                        "edge_tx_bytes": 6000,
                        "edge_rx_bytes": 7000,
                        "lo_tx_bytes": 8000,
                        "lo_rx_bytes": 8000,
                    }
                )
            )

    def _run(
        self, n: int, *flags: str, change: _Row | None = None, valid: bool = True
    ) -> dict[str, object]:
        """执行 CLI，确认标准输出只有一条脱敏结果且无额外异常详情。

        :param n: 门店数。
        :param flags: 场景选项。
        :param change: 篡改总部指定事件第一次出现的字段。
        :param valid: 预期校验是否成功。
        """
        for side in "AB":
            rows = _rows(side, n, "--isolation" in flags)
            if change and side == "B":
                next(row for row in rows if row["event"] == change["event"]).update(
                    change
                )
            (self.root / f"{side}.jsonl").write_text(
                "".join(json.dumps(r) + "\n" for r in rows)
            )
        result = subprocess.run(
            [
                sys.executable,
                "-IB",
                str(_REPORT),
                "--root",
                str(self.root),
                "--stores",
                str(n),
                *flags,
            ],
            check=False,
            capture_output=True,
            text=True,
            timeout=5,
        )
        self.assertEqual(result.stderr, "")
        self.assertEqual(result.returncode, 0 if valid else 1, result.stdout)
        self.assertEqual(len(result.stdout.splitlines()), 1)
        for forbidden in (_SECRET, str(self.root), f"{1:016x}"):
            self.assertNotIn(forbidden, result.stdout)
        data: dict[str, object] = json.loads(result.stdout)
        self.assertEqual(data["event"], "fleet_summary" if valid else "fleet_invalid")
        if not valid:
            self.assertEqual(set(data), {"time", "event", "stage"})
        return data

    def test_aggregate_statistics(self) -> None:
        """按调度次序还原门店，峰值取最大，连接分钟按每个客户端分别累计。"""
        data = self._run(9, "--aggregate-approved")
        self.assertEqual(data["order"], [9, *range(1, 9)])
        self.assertEqual(
            data["latency_us"], {"p50": 500, "p95": 900, "p99": 900, "p100": 900}
        )
        stores = data["A"]
        assert isinstance(stores, dict)
        self.assertEqual(stores["mqtt"]["minutes"], 9)
        self.assertEqual(stores["mqtt"]["peak_publish"], 2)
        self.assertEqual(stores["mqtt"]["sent_count"], 18)
        self.assertEqual(self._run(8)["scenario"], "exact")
        self._run(9, valid=False)

    def test_cloud_paths_and_malformed_inputs(self) -> None:
        """云端参数只用于校验场景，日志中的异常字段和错误参数一律不转述。"""
        flags = [
            part
            for name in ("issuer", "status", "device-a", "device-b")
            for part in ("--" + name, _SECRET)
        ]
        self.assertEqual(self._run(1, "--cloud", *flags)["scenario"], "cloud")
        self._run(1, "--cloud", "--aggregate-approved", *flags, valid=False)
        switch = self._run(
            1,
            "--cloud",
            "--aggregate-approved",
            *flags,
            change={
                "event": "fleet_release",
                "expands": 1,
                "narrows": 1,
                "peak_subscriptions": 9,
            },
        )
        self.assertEqual(switch["scenario"], "cloud-switch")
        self._run(2, "--cloud", *flags, valid=False)
        self._run(1, "--" + _SECRET, valid=False)
        self._run(1, change={"event": "fleet_start", "secret": _SECRET}, valid=False)
        (self.root / "A.resources.json").write_text('{"user_ms": 0, "user_ms": 1}')
        self.assertEqual(self._run(1, valid=False)["stage"], "duplicate_key")

    def test_isolation_and_stage_failures(self) -> None:
        """缺少探测、限流失控、会话错配和伪造的查询完成都不能签发成功摘要。"""
        self.assertEqual(self._run(9, "--isolation")["scenario"], "isolation")
        for event, key, value in (
            ("fleet_release", "duplicates", 0),
            ("fleet_release", "narrows", 0),
            ("fleet_release", "peak_publish", 9),
            ("fleet_release", "minutes", 2),
            ("fleet_ready", "active", 3),
            ("fleet_ready", "order", 1),
            ("fleet_ready", "wait_ms", False),
            ("fleet_ready", "time", "2026-12-18T20:00:00Z"),
            ("fleet_ready", "leader", False),
            ("control_query", "sample", 13),
            ("fleet_complete", "session", "f" * 16),
        ):
            with self.subTest(key=key):
                self._run(
                    9, "--isolation", change={"event": event, key: value}, valid=False
                )
