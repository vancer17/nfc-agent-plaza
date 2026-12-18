"""P2-R0-M6 多店实验双端验收。

只读临时目录的结构化日志与资源计数，不读取云端身份材料。按关系编号核对
两侧协商、信令释放、控制查询和会话结束。输出一条北京时间汇总，丢弃会话
摘要和全部原始日志，失败只报本地定义的阶段。
"""

import argparse
import json
import re
import sys
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Never

# -I 模式只补入受控脚本目录，沿用 M5 的重复键防护、候选路径与时区规则。
if sys.flags.isolated:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from m5_report import _CLOCK, _STRINGS, _check, _Mismatch, _object

_Row = dict[str, str | int]
_RESOURCES = {
    "wall_ms",
    "user_ms",
    "system_ms",
    "max_rss_kib",
    "edge_tx_bytes",
    "edge_rx_bytes",
    "lo_tx_bytes",
    "lo_rx_bytes",
}
_METRICS = {
    "sent_bytes",
    "received_bytes",
    "sent_count",
    "received_count",
    "duplicates",
    "rejected",
    "peak_subscriptions",
    "expands",
    "narrows",
    "minutes",
    "connected_ms",
    "peak_publish",
    "mqtt_sent_bytes",
    "mqtt_received_bytes",
    "invalid",
}
_FIELDS = {
    "fleet_start": {"stores", "clients", "setup_ms"},
    "fleet_ready": {
        "index",
        "session",
        "leader",
        "path",
        "wait_ms",
        "ready_ms",
        "order",
        "active",
        "video_tracks",
    },
    "fleet_release": {"index", "released"} | _METRICS,
    "fleet_released": {"elapsed_ms"},
    "control_query": {"seq", "sample", "latency_us"},
    "fleet_complete": {"index", "session"},
}


class _Parser(argparse.ArgumentParser):
    """参数错误同样禁止输出请求中的文件名和身份路径。"""

    def error(self, message: str) -> Never:
        """仅返回固定的参数错误标识。

        :param message: argparse 生成的原始诊断，可能含敏感输入。
        """
        raise _Mismatch("arguments")


def _options() -> tuple[Path, int, str]:
    """核对与启动脚本相同的实验边界，只保留目录、门店数和固定场景名称。"""
    parser = _Parser(allow_abbrev=False)
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--stores", type=int, required=True, choices=range(1, 51))
    for flag in ("cloud", "isolation", "aggregate-approved"):
        parser.add_argument("--" + flag, action="store_true")
    for option in ("issuer", "status", "device-a", "device-b"):
        parser.add_argument("--" + option)
    args = parser.parse_args()
    external = (args.issuer, args.status, args.device_a, args.device_b)
    n = args.stores
    _check(not (args.isolation and (args.cloud or args.aggregate_approved)), "scenario")
    if args.cloud:
        _check(n == 1 and all(external), "cloud")
        return args.root, n, "cloud-switch" if args.aggregate_approved else "cloud"
    _check(not any(external), "local")
    if args.isolation:
        _check(n == 9, "isolation")
        return args.root, n, "isolation"
    _check((n > 8) == args.aggregate_approved, "approval")
    return args.root, n, "aggregate" if n > 8 else "exact"


def _read(path: Path, side: str) -> list[_Row]:
    """限制记录大小和字段类型，不接受重复键、布尔计数、跨端事件或未知字段。

    :param path: 当前端事件文件或资源文件。
    :param side: 来源角色。空串表示仅含数字的资源文件。
    """
    _check(
        not path.is_symlink() and path.is_file() and path.stat().st_size <= 2**20, "log"
    )
    rows = []
    with path.open("rb") as stream:
        for line in stream:
            _check(len(line) <= 8192, "size")
            raw = json.loads(line, object_pairs_hook=_object)
            _check(isinstance(raw, dict), "record")
            fields = _RESOURCES
            if side:
                event = raw.get("event")
                _check(event in _FIELDS, "event")
                _check(raw["side"] == side, "side")
                fields = _FIELDS[event] | {"time", "event", "side"}
            _check(set(raw) == fields, "fields")
            row: _Row = {}
            for key, value in raw.items():
                if key in {"side", "event"}:
                    pass  # 已与当前角色和本地事件名精确比对。
                elif key in {"time", "session", "path"}:
                    _check(
                        isinstance(value, str)
                        and bool(re.fullmatch(_STRINGS[key], value)),
                        "text",
                    )
                    if key == "time":
                        _check(datetime.fromisoformat(value).tzinfo == _CLOCK, "time")
                elif key in {"leader", "released"}:
                    _check(type(value) is bool, "flag")
                else:
                    _check(type(value) is int and 0 <= value < 2**63, "number")
                row[key] = value
            rows.append(row)
    _check(bool(rows) if side else len(rows) == 1, "empty")
    return rows


def _percentiles(samples: list[int]) -> dict[str, int]:
    """按最近秩计算分位，不对少量门店的实测耗时做插值。

    :param samples: 同一阶段的非空整数耗时。
    """
    values = sorted(samples)
    return {f"p{p}": values[(p * len(values) - 1) // 100] for p in (50, 95, 99, 100)}


def _release(row: _Row, hq: bool, count: int, scenario: str) -> None:
    """验证单客户端收发、订阅转换、隔离和发布限流，禁止端内合计掩盖单店故障。

    :param row: 单个 MQTT 客户端的释放事件。
    :param hq: 是否为总部客户端。
    :param count: 门店总数。
    :param scenario: 是否有专用的四次异常发布或云端订阅切换。
    """
    sent = received = count * 2 if hq else 2
    isolation = scenario == "isolation"
    injected = isolation and hq
    if injected:
        received += 4
    injecting = isolation and not hq and row["index"] == 1
    if injecting:
        sent += 4
    _check(row["released"] is True, "release")
    _check(row["sent_count"] == sent and row["received_count"] == received, "messages")
    _check(
        (row["invalid"], row["rejected"], row["duplicates"])
        == ((1, 2, 1) if injected else (0, 0, 0)),
        "isolation_counts",
    )
    aggregate = hq and (count > 8 or scenario == "cloud-switch")
    _check(row["expands"] == row["narrows"] == int(aggregate), "switch")
    # 隔离样本从 1 号门店额外订阅两个标签，发送后立即恢复。
    peak = (9 if aggregate else count) if hq else (3 if injecting else 1)
    _check(row["peak_subscriptions"] == peak, "subscriptions")
    _check(1 <= int(row["peak_publish"]) <= min(8, sent), "publish")
    duration = int(row["connected_ms"])
    _check(duration > 0 and row["minutes"] == (duration + 59999) // 60000, "minutes")
    for key in ("sent_bytes", "received_bytes"):
        _check(0 < int(row[key]) <= int(row["mqtt_" + key]), "traffic")


@dataclass(frozen=True)
class _Endpoint:
    """保留仅供本轮交叉核验的就绪事件，以及可公开的计数。"""

    ready: dict[int, _Row]
    latency: dict[int, int]
    summary: dict[str, object]
    mqtt: dict[str, int]
    start: str
    finish: str


def _endpoint(root: Path, side: str, count: int, scenario: str) -> _Endpoint:
    """按单端事件顺序核对所有关系，允许门店独立释放、总部并发查询。

    :param root: 受控实验目录。
    :param side: 门店集合 A 或总部 B。
    :param count: 预期关系数。
    :param scenario: 隔离、切换或普通场景。
    """
    rows = _read(root / f"{side}.jsonl", side)
    hq = side == "B"
    clients = {0} if hq else set(range(1, count + 1))
    start = rows[0]
    _check(
        start["event"] == "fleet_start"
        and start["stores"] == count
        and start["clients"] == len(clients),
        "start",
    )
    ready: dict[int, _Row] = {}
    released: set[int] = set()
    complete: set[int] = set()
    latency: dict[int, int] = {}
    totals = dict.fromkeys(sorted(_METRICS), 0)
    elapsed = None
    for row in rows[1:]:
        event = row["event"]
        index = int(row.get("index", row.get("seq", 0)))
        if event == "fleet_ready":
            _check(1 <= index <= count and index not in ready, "index")
            _check(
                row["video_tracks"] == 0
                and int(row["ready_ms"]) >= int(row["wait_ms"]),
                "ready",
            )
            if hq:
                _check(1 <= int(row["active"]) <= 2, "ice")
            else:
                _check(
                    row["order"] == row["active"] == 1 and row["wait_ms"] == 0, "store"
                )
            ready[index] = row
        elif event == "fleet_release":
            _check(
                index in clients - released
                and (len(ready) == count if hq else index in ready),
                "release_order",
            )
            _release(row, hq, count, scenario)
            released.add(index)
            for key, current in totals.items():
                value = int(row[key])
                totals[key] = (
                    max(current, value) if key.startswith("peak_") else current + value
                )
        elif event == "fleet_released":
            _check(elapsed is None and released == clients, "barrier")
            elapsed = int(row["elapsed_ms"])
            _check(
                elapsed >= max(int(r["ready_ms"]) for r in ready.values()), "elapsed"
            )
        elif event == "control_query":
            _check(
                hq
                and elapsed is not None
                and index in ready
                and index not in latency
                and row["sample"] == 12,
                "query",
            )
            latency[index] = int(row["latency_us"])
        elif event == "fleet_complete":
            _check(
                elapsed is not None
                and index in ready
                and index not in complete
                and (not hq or index in latency),
                "complete",
            )
            _check(row["session"] == ready[index]["session"], "control")
            complete.add(index)
        else:
            raise _Mismatch("sequence")
    _check(len(complete) == count, "unfinished")
    summary = {
        "resources": _read(root / f"{side}.resources.json", "")[0],
        "clients": len(clients),
        "mqtt": totals,
        "setup_ms": start["setup_ms"],
        "elapsed_ms": elapsed,
        "peak_active": max(int(r["active"]) for r in ready.values()),
        "wait_ms": _percentiles([int(r["wait_ms"]) for r in ready.values()]),
        "ready_ms": _percentiles([int(r["ready_ms"]) for r in ready.values()]),
        "negotiation_ms": _percentiles(
            [int(r["ready_ms"]) - int(r["wait_ms"]) for r in ready.values()]
        ),
    }
    return _Endpoint(
        ready, latency, summary, totals, str(start["time"]), str(rows[-1]["time"])
    )


def _verify(root: Path, count: int, scenario: str) -> dict[str, object]:
    """对齐两端会话与次序，不将会话标识、配置路径和原始凭据写回报告。

    :param root: 一次性回执目录。
    :param count: 预期门店数。
    :param scenario: 已校验的实验类型。
    """
    a, b = (_endpoint(root, side, count, scenario) for side in "AB")
    _check(len({row["session"] for row in a.ready.values()}) == count, "unique")
    _check(
        a.mqtt["sent_bytes"] == b.mqtt["received_bytes"]
        and b.mqtt["sent_bytes"] == a.mqtt["received_bytes"],
        "payload",
    )
    expected = list(range(1, count + 1))
    orders = {int(b.ready[i]["order"]): i for i in expected}
    _check(sorted(orders) == expected and orders[1] == count, "priority")
    details = []
    for i in expected:
        left, right = a.ready[i], b.ready[i]
        _check(
            left["session"] == right["session"]
            and left["leader"] is not right["leader"],
            "session",
        )
        details.append(
            {
                "index": i,
                "order": right["order"],
                "active": right["active"],
                "path": right["path"],
                "wait_ms": right["wait_ms"],
                "ready_ms": right["ready_ms"],
                "store_ready_ms": left["ready_ms"],
                "latency_us": b.latency[i],
            }
        )
    return {
        "event": "fleet_summary",
        "scenario": scenario,
        "stores": count,
        "start": min(a.start, b.start),
        "time": max(a.finish, b.finish),
        "A": a.summary,
        "B": b.summary,
        "latency_us": _percentiles(list(b.latency.values())),
        "order": [orders[i] for i in expected],
        "per_store": details,
    }


def main() -> int:
    """输出单条摘要。任一证据缺损均返回非零状态并禁止原始异常逃逸。"""
    try:
        result = _verify(*_options())
    except (
        _Mismatch,
        OSError,
        KeyError,
        ValueError,
        TypeError,
        RecursionError,
        OverflowError,
    ) as exc:
        print(
            json.dumps(
                {
                    "time": datetime.now(_CLOCK).isoformat(timespec="milliseconds"),
                    "event": "fleet_invalid",
                    "stage": str(exc) if isinstance(exc, _Mismatch) else "record",
                }
            )
        )
        return 1
    print(json.dumps(result))
    return 0


if __name__ == "__main__":
    sys.exit(main())
