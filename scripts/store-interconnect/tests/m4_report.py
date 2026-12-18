"""M3 双线路及 M4 两类试验的受限回执。仅汇集同一轮的两端事件，不回显原始消息。"""

import json
import re
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

_TEXT = {
    "event": r"direct_(?:listening|file_ready|negotiated|ready|complete|failed)|control_(?:open|query|watch|revoked|complete)",
    "time": r"[0-9-]{10}T[0-9:.]+\+08:00",
    "stage": r"[a-z0-9_]{1,40}",
    "transport": r"mqtts|wss|file",
    "step": r"hello|welcome|offer|answer",
    "path": r"v[46]:(?:srflx|prflx|host)-(?:srflx|prflx|host)",
    "candidates": r"(?:host|srflx)[46]=\d+(?:,(?:host|srflx)[46]=\d+)*",
}
_NUMBERS = {
    "sample",
    "setup_ms",
    "contact_ms",
    "negotiation_ms",
    "handshake_ms",
    "ready_ms",
    "elapsed_ms",
    "sent_bytes",
    "received_bytes",
    "max_bytes",
    "sent_count",
    "queries",
    "seq",
    "latency_us",
    "heartbeats",
    "frames",
    "video_tracks",
    "idle_frames",
    "first_frame_ms",
    "revoke_ms",
    "hold_ms",
    "denied",
    "mqtt_sessions",
}
_FLAGS = {"leader", "signal_released", "stopped", "revoked"}
_Row = dict[str, str | int]


def _read(path: Path, side: str, iteration: int) -> list[_Row]:
    """只保留白名单范围内的字段，忽略未知输入的详细内容。

    :param path: 单个端点本轮输出。
    :param side: 由父进程确定的端点角色。
    :param iteration: 本次试验的轮次。
    """
    rows: list[_Row] = []
    for line in path.read_text().splitlines() if path.is_file() else []:
        try:
            raw = json.loads(line)
        except ValueError:
            break
        if not isinstance(raw, dict) or raw.get("side", side) != side:
            break
        row = {
            k: v
            for k, v in raw.items()
            if (k in _TEXT and isinstance(v, str) and re.fullmatch(_TEXT[k], v))
            or (k in _NUMBERS and type(v) is int and v >= 0)
            or (k in _FLAGS and type(v) is bool)
        }
        if "event" not in row or "time" not in row:
            break
        rows.append(dict(row, round=iteration, side=side))
    else:
        if rows and rows[-1]["event"] in (
            "control_complete",
            "direct_complete",
            "direct_failed",
        ):
            return rows
    now = datetime.now(timezone(timedelta(hours=8))).isoformat(timespec="milliseconds")
    stage = "peer_start" if path.with_suffix(".ready").exists() else "network_setup"
    rows.append(
        {
            "time": now,
            "event": "field_failed",
            "stage": "runner" if path.exists() else stage,
            "round": iteration,
            "side": side,
        }
    )
    return rows


def _verified(
    events: list[_Row], side: str, queries: int, revoke: bool, views: int
) -> bool:
    """核对同一端点的握手、查询、视频启停和结束证据，防止重连后拼接回执。

    :param events: 本端按原始顺序输出的受限事件。
    :param side: 来源端 A 或请求端 B。
    :param queries: 预期查询数。
    :param revoke: 是否要求来源端证明撤权。
    :param views: 预期观看次数。
    """
    names = [row["event"] for row in events]
    stages = ["direct_listening", "direct_ready", "control_open", "control_complete"]
    if [name for name in names if name in stages] != stages or names[-1] != stages[-1]:
        return False
    ready = events[names.index("direct_ready")]
    opened = names.index("control_open")
    closed = events[-1]
    local_revoke = revoke and side == "A"
    if (
        ready.get("signal_released") is not True
        or events[opened].get("video_tracks") != 0
        or closed.get("queries") != queries
        or closed.get("signal_released") is not True
        or closed.get("video_tracks") != 0
        or not closed.get("heartbeats")
        or closed.get("stopped") is not True
        or closed.get("revoked") is not local_revoke
        or any(name in ("direct_failed", "direct_complete") for name in names)
        or any(str(name).startswith("control_") for name in names[:opened])
    ):
        return False
    requests = [row for row in events if row["event"] == "control_query"]
    expected = list(range(1, queries + 1)) if side == "B" else []
    if [row.get("seq") for row in requests] != expected or any(
        row.get("sample") != 12 or "latency_us" not in row for row in requests
    ):
        return False
    watches = [row for row in events if row["event"] == "control_watch"]
    if len(watches) != views or any(
        row.get("stopped") is not True
        or not row.get("frames")
        or row.get("idle_frames") != 0
        or (side == "B" and "first_frame_ms" not in row)
        for row in watches
    ):
        return False
    denials = [row for row in events if row["event"] == "control_revoked"]
    if not local_revoke:
        return not denials
    return (
        len(denials) == 1
        and denials[0].get("denied") == 1
        and denials[0].get("stopped") is True
        and isinstance(denials[0].get("revoke_ms"), int)
        and int(denials[0]["revoke_ms"]) <= 1000
    )


def main(root: Path, iteration: int, queries: int, revoke: bool, views: int) -> int:
    """仅两端同轮均满足指定完成条件时认定成功。失败也会输出脱敏进度。

    :param root: 独立试验目录。
    :param iteration: 本次试验的轮次。
    :param queries: 预期复用查询数，M3 为零。
    :param revoke: 是否核验本地方撤权。
    :param views: 两端必须分别提供的观看回执数量。
    """
    rows: list[_Row] = []
    failed = False
    for side in "AB":
        events = _read(root / (side + ".jsonl"), side, iteration)
        rows.extend(events)
        if queries:
            failed |= not _verified(events, side, queries, revoke, views)
        else:
            failed |= events[-1]["event"] != "direct_complete"
    for row in sorted(rows, key=lambda event: event["time"]):
        print(json.dumps(row))
    return int(failed)


if __name__ == "__main__":
    sys.exit(
        main(
            Path(sys.argv[1]),
            int(sys.argv[2]),
            int(sys.argv[3]),
            sys.argv[4] == "1",
            int(sys.argv[5]),
        )
    )
