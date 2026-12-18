"""M5 双端恢复回执校验。仅保留固定字段，按双方单调时间与真实注入时刻计算恢复分段。

本脚本运行于隔离目录回收之前。进程重启时用新进程启动代表发现，不借用前一代
的订阅时间；换网与单向阻断场景则必须有两侧自主发现控制失联的证据。
"""

import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

# -I 不会自动加入脚本目录。只从同目录复用 M4 允许公开的事件字段。
if sys.flags.isolated:
    sys.path.insert(0, str(Path(__file__).resolve().parent))

from m4_report import _FLAGS, _NUMBERS, _TEXT

_Row = dict[str, str | int]
_CLOCK = timezone(timedelta(hours=8))
_SCENARIOS = {"restart", "renumber", "oneway", "window", "mixed", "delayed"}
_EVENT = r"recovery_(?:start|wait|listening|contact|offer|ready|lost|retry|complete|clock)|fault_(?:injected|cleared)"
_STRINGS = {
    **_TEXT,
    "event": _TEXT["event"] + "|" + _EVENT,
    "session": "[0-9a-f]{16}",
    "diagnostic": _TEXT["stage"],
    "side": "[AB]",
    "scenario": "restart|renumber|oneway|window|mixed|delayed",
}
_COUNTS = _NUMBERS | {
    "monotonic_ms",
    "index",
    "period",
    "offset",
    "wait_ms",
    "attempt",
    "delay_ms",
    "hellos",
    "dropped_packets",
}


class _Mismatch(Exception):
    """仅携带校验器定义的固定错误阶段，禁止带入原始事件。"""


def _check(condition: bool, stage: str) -> None:
    """校验失败时仅保留固定阶段，优化现场定位。

    :param condition: 本项证据是否通过。
    :param stage: 不含输入内容的本地阶段名称。
    """
    if not condition:
        raise _Mismatch(stage)


def _object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    """拒绝有歧义的 JSON 字段。

    :param pairs: 按原顺序保留的全部键值对。
    """
    value = dict(pairs)
    _check(len(value) == len(pairs), "duplicate_key")
    return value


def _read(path: Path, side: str, scenario: str, rows: list[_Row]) -> None:
    """逐条过滤，文件损坏时保留已经核实的脱敏事件。

    :param path: 由启动器构造的本轮日志路径。
    :param side: 本端角色，空串表示故障注入器。
    :param scenario: 本轮故障类型。
    :param rows: 接收本文件的已过滤记录。
    """
    _check(
        not path.is_symlink() and path.is_file() and path.stat().st_size <= 2**20, "log"
    )
    last = 0
    with path.open("rb") as stream:
        for line in stream:
            _check(len(line) <= 8192, "size")
            raw = json.loads(line, object_pairs_hook=_object)
            _check(isinstance(raw, dict), "record")
            row: _Row = {}
            for key, value in raw.items():
                if key in _STRINGS:
                    _check(
                        isinstance(value, str)
                        and bool(re.fullmatch(_STRINGS[key], value)),
                        "text",
                    )
                elif key in _COUNTS:
                    _check(type(value) is int and 0 <= value < 2**63, "number")
                elif key in _FLAGS:
                    _check(type(value) is bool, "flag")
                else:
                    continue
                row[key] = value
            event = str(row["event"])
            _check(datetime.fromisoformat(str(row["time"])).tzinfo == _CLOCK, "time")
            if side:
                _check(
                    row.get("side") == side and not event.startswith("fault_"), "side"
                )
            else:
                _check(
                    row.get("scenario") == scenario
                    and event.startswith("fault_")
                    and "side" not in row,
                    "fault",
                )
            if event.startswith(("recovery_", "fault_")):
                _check(
                    int(row["index"]) > 0 and int(row["monotonic_ms"]) >= last, "clock"
                )
                last = int(row["monotonic_ms"])
            rows.append(row)


def _endpoint(rows: list[_Row], side: str, scenario: str, rounds: int) -> list[_Row]:
    """按单个端点的实际输出顺序校验代次、操作数与就绪屏障。

    :param rows: 本端脱敏记录。
    :param side: 来源端 A 或接收端 B。
    :param scenario: 本轮故障类型。
    :param rounds: 初连加上恢复次数。
    :return: 按代次排列的本端就绪事件。
    """
    _check(
        bool(rows)
        and rows[0]["event"] == "recovery_start"
        and rows[-1]["event"] == "recovery_complete",
        "endpoints",
    )
    ready = [row for row in rows if row["event"] == "recovery_ready"]
    _check(len(ready) == rounds, "rounds")
    leader = ready[0]["leader"]
    expected = []
    for index in range(1, rounds + 1):
        if index == 1 or scenario == "restart":
            expected.append("recovery_start")
        else:
            expected.append("recovery_lost")
        if leader:
            expected.append("recovery_offer")
        expected.append("direct_ready")
        if side == "B":
            expected.append("control_query")
        expected.append("recovery_ready")
    expected.append("recovery_complete")
    optional = {
        "direct_listening",
        "direct_negotiated",
        "recovery_wait",
        "recovery_clock",
        "recovery_listening",
        "recovery_contact",
        "recovery_retry",
    }
    _check(
        [row["event"] for row in rows if row["event"] not in optional] == expected,
        "sequence",
    )
    current = 1
    listening = contacted = False
    for row in rows:
        event = row["event"]
        index = (
            current - 1 if event in ("recovery_lost", "recovery_complete") else current
        )
        _check(
            row.get("index", index) == index and row.get("leader", leader) is leader,
            "generation",
        )
        if event == "recovery_listening":
            listening, contacted = True, False
        if event == "recovery_contact":
            _check(listening and (int(row["hellos"]) > 0) is leader, "contact")
            contacted = True
        if event in ("recovery_offer", "direct_ready"):
            _check(contacted, "subscription")
        if event in ("direct_ready", "recovery_ready"):
            _check(row.get("signal_released") is True, "release")
        if event == "recovery_lost":
            _check("stage" in row, "loss")
        if event == "control_query":
            _check(row.get("sample") == 12 and row.get("seq") == current, "query")
        if event == "recovery_ready":
            _check(
                row.get("leader") is leader
                and row.get("sample") == 12
                and row.get("video_tracks") == 0
                and int(row["heartbeats"]) >= 1,
                "sample",
            )
            current += 1
            listening = contacted = False
    return ready


def _when(rows: list[_Row], event: str, index: int) -> int:
    """取指定代次首次出现的单调时间，缺失事件直接拒绝。

    :param rows: 已校验的单端或注入器事件。
    :param event: 目标阶段。
    :param index: 控制代次或故障序号。
    """
    for row in rows:
        if row["event"] == event and row["index"] == index:
            return int(row["monotonic_ms"])
    raise _Mismatch("missing")


def _verify(streams: dict[str, list[_Row]], scenario: str, faults: int) -> list[_Row]:
    """交叉核验双端代次、故障注入数量和恢复时序。

    :param streams: 两端日志与注入器事件。
    :param scenario: 本轮故障类型。
    :param faults: 预期故障次数。
    :return: 每次故障的分段时延。
    """
    left, right = (
        _endpoint(streams[side], side, scenario, faults + 1) for side in "AB"
    )
    _check(left[0]["leader"] is not right[0]["leader"], "offer")
    offsets = {
        int(row["offset"])
        for side in "AB"
        for row in streams[side]
        if row["event"] == "recovery_start"
    }
    _check(len(offsets) == 1 and max(offsets) < 30, "offset")
    sessions = [row["session"] for row in left]
    _check(
        sessions == [row["session"] for row in right]
        and len(set(sessions)) == len(sessions),
        "session",
    )
    log = streams[""]
    _check(
        [(row["event"], row["index"]) for row in log]
        == [
            (event, i)
            for i in range(1, faults + 1)
            for event in ("fault_injected", "fault_cleared")
        ],
        "fault_sequence",
    )
    results: list[_Row] = []
    restart = scenario == "restart"
    for i in range(1, faults + 1):
        injected, cleared = log[2 * i - 2 : 2 * i]
        start = int(injected["monotonic_ms"])
        clear = int(cleared["monotonic_ms"])
        found = []
        subscribed = []
        for side in "AB":
            rows = streams[side]
            detected = (
                _when(rows, "recovery_start", i + 1)
                if restart
                else _when(rows, "recovery_lost", i)
            )
            listen = _when(rows, "recovery_listening", i + 1)
            done = _when(rows, "recovery_ready", i + 1)
            _check(
                _when(rows, "recovery_ready", i) <= start <= detected <= listen <= done
                and clear <= done,
                "timeline",
            )
            _check(not restart or clear <= detected, "restart")
            found.append(detected)
            subscribed.append(listen)
        if scenario == "oneway":
            _check(min(found) <= clear and int(cleared["dropped_packets"]) > 0, "drop")
        finish = max((left[i], right[i]), key=lambda row: int(row["monotonic_ms"]))
        end = int(finish["monotonic_ms"])
        results.append(
            {
                "time": finish["time"],
                "event": "recovery_measurement",
                "scenario": scenario,
                "index": i,
                "detection_source": "process_start" if restart else "control_loss",
                "detection_ms": max(found) - start,
                "wait_ms": max(subscribed) - max(found),
                "recovery_ms": end - start,
                "post_clear_ms": end - clear,
            }
        )
    return results


def main(root: Path, scenario: str, faults: int) -> int:
    """即使一方失败也输出另一端的脱敏证据，失败样本不输出成功时延。

    :param root: 启动脚本创建的私有临时目录。
    :param scenario: 调用方选定的故障类型。
    :param faults: 预期故障次数。
    """
    if scenario not in _SCENARIOS or not (
        faults == 0 if scenario in {"window", "mixed", "delayed"} else 1 <= faults <= 10
    ):
        return 2
    streams: dict[str, list[_Row]] = {"A": [], "B": [], "": []}
    reason = ""
    for side, rows in streams.items():
        try:
            _read(root / ((side or "faults") + ".jsonl"), side, scenario, rows)
        except (
            OSError,
            ValueError,
            TypeError,
            KeyError,
            RecursionError,
            OverflowError,
            _Mismatch,
        ):
            reason = "record"
    events = [row for rows in streams.values() for row in rows]
    if not reason:
        try:
            events.extend(_verify(streams, scenario, faults))
        except _Mismatch as exc:
            reason = str(exc)
        except (TypeError, KeyError, ValueError):
            reason = "missing"
    if reason:
        events.append(
            {
                "time": datetime.now(_CLOCK).isoformat(timespec="milliseconds"),
                "event": "recovery_invalid",
                "stage": reason,
            }
        )
    for event in sorted(events, key=lambda row: row["time"]):
        print(json.dumps(event))
    return int(bool(reason))


if __name__ == "__main__":
    if len(sys.argv) != 4 or not re.fullmatch("[0-9]{1,2}", sys.argv[3]):
        sys.exit(2)
    sys.exit(main(Path(sys.argv[1]), sys.argv[2], int(sys.argv[3])))
