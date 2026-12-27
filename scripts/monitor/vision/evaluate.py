"""离线对照回放与逐区域人工标注。用相对片头的秒数匹配事件，不需要任何身份信息。"""

import argparse
import json
from math import inf
from pathlib import Path


def _seconds(value: object, limit: float = inf) -> float:
    if type(value) not in (int, float) or not 0 <= value < inf or value > limit:
        raise ValueError("秒数必须有限、非负且在本片时长内")
    return float(value)


def _match(
    truth: list[tuple[float, float]],
    detected: list[tuple[float, float]],
    tolerance: float,
) -> tuple[int, float | None]:
    """按事件时刻一对一配对。优先最多配对，再最小化时差；同刻多人按时长消歧。"""
    # 排序后的时间轴上保留不交叉的最优配对。滚动行仅存负配对数、时差、时长误差。
    ordered = sorted(detected)
    row = [(0, 0.0, 0.0)] * (len(ordered) + 1)
    for at, duration in sorted(truth):
        previous = row
        row = [previous[0]]
        for j, (time, seconds) in enumerate(ordered, 1):
            best = min(row[-1], previous[j])
            delta = abs(time - at)
            if delta <= tolerance + 1e-6:
                count, offset, error = previous[j - 1]
                best = min(
                    best, (count - 1, offset + delta, error + abs(seconds - duration))
                )
            row.append(best)
    count, _, error = row[-1]
    return -count, round(error / -count, 6) if count else None


def _measure(channel: dict, zone: dict, tolerance: float) -> dict:
    """进区按进入时刻、完整访问按离开时刻分别评测，避免用时长阈值滤掉计时误差。"""
    span = _seconds(channel["spanSeconds"])
    key = zone["key"]
    if key not in {z["key"] for z in channel["summary"]["zones"]}:
        raise ValueError("标注区域未出现在该机位的回放中")
    if not isinstance(zone["visits"], list):
        raise TypeError("visits 必须为数组，空场填写空数组")
    expected, complete = [], []
    for label in zone["visits"]:
        if not isinstance(label, dict) or label.keys() != {"enter", "exit"}:
            raise ValueError("每次访问仅包含 enter 和 exit，未完成时 exit 填 null")
        start = _seconds(label["enter"], span)
        expected.append((start, 0.0))
        if label["exit"] is not None:
            end = _seconds(label["exit"], span)
            if end <= start:
                raise ValueError("离开时间须晚于进入时间")
            complete.append((end, end - start))

    found, finished = [], []
    for event in channel["events"]:
        if event["key"] != key:
            continue
        at = _seconds(event["at"], span)
        if event["kind"] == "enter":
            found.append((at, 0.0))
        if event["kind"] == "dwell":
            finished.append((at, _seconds(event["seconds"], at)))

    matched, _ = _match(expected, found, tolerance)
    pairs, mae = _match(complete, finished, tolerance)
    return {
        "camera": channel["camera"],
        "key": key,
        "trueEntries": len(expected),
        "detectedEntries": len(found),
        "matchedEntries": matched,
        "missedEntries": len(expected) - matched,
        "falseEntries": len(found) - matched,
        "trueCompleted": len(complete),
        "detectedCompleted": len(finished),
        "matchedCompleted": pairs,
        "coverage": round(pairs / len(complete), 6) if complete else None,
        "dwellMaeSeconds": mae,
    }


def evaluate(replay: dict, truth: dict, tolerance: float = 1.0) -> dict:
    """只核对明确标注的机位和区域，未标注区域不当成空场。"""
    tolerance = _seconds(tolerance)
    channels = {ch["camera"]: ch for ch in replay["channels"]}
    if len(channels) != len(replay["channels"]):
        raise ValueError("回放出现重复机位")
    if (
        truth.keys() != {"zones"}
        or not isinstance(truth["zones"], list)
        or not truth["zones"]
    ):
        raise ValueError("必须提供非空的 zones 标注数组")
    results, seen = [], set()
    for zone in truth["zones"]:
        if not isinstance(zone, dict) or zone.keys() != {"camera", "key", "visits"}:
            raise ValueError("区域标注仅包含 camera、key 和 visits")
        pair = zone["camera"], zone["key"]
        if pair[0] not in channels or pair in seen:
            raise ValueError("标注机位不存在，或重复标注同一机位的同一区域")
        seen.add(pair)
        results.append(_measure(channels[pair[0]], zone, tolerance))
    return {"toleranceSeconds": tolerance, "zones": results}


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("replay", type=Path, help="monitor:replay 输出的纯 JSON 文件")
    parser.add_argument("truth", type=Path, help="人工逐区域标注 JSON 文件")
    parser.add_argument(
        "--tolerance", type=float, default=1.0, help="事件匹配容差（秒）"
    )
    args = parser.parse_args()
    try:
        data = json.loads(args.replay.read_text(encoding="utf-8"))
        truth = json.loads(args.truth.read_text(encoding="utf-8"))
        report = evaluate(data, truth, args.tolerance)
    except (OSError, ValueError, OverflowError) as error:
        parser.error(str(error))
    except (KeyError, AttributeError, TypeError):
        parser.error("回放或人工标注 JSON 结构不正确")
    print(json.dumps(report, ensure_ascii=False, indent=2))


if __name__ == "__main__":
    main()
