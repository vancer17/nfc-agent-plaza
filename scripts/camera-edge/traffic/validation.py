"""客流封闭验收。以独立计划、人工真值、回放输出三份本地清单计分，报告不包含轨迹或临时编号。"""

import argparse
import json
import math
from bisect import bisect_left, bisect_right
from collections import Counter
from collections.abc import Iterable
from dataclasses import dataclass, field
from itertools import pairwise
from pathlib import Path
from statistics import median

from .store import EVENTS, identifier

type Row = dict[str, object]  # 每一行是独立的计划、标注或算法记录。
type Span = tuple[float, float]  # 结束时刻和持续秒数；瞬时事件的持续秒数为零。


def _positive(value: object) -> float:
    """统一拒绝布尔型、负数与非有限的时钟、计数和时长。"""
    if type(value) not in (int, float) or not isinstance(value, (int, float)) or not 0 <= value < math.inf:
        raise ValueError("验收时间或数值无效")
    return float(value)


def _id(value: object) -> str:
    """清单中的标识限片段内短编号，禁止使用自由文本备注作关联。"""
    if not isinstance(value, str) or not identifier(value):
        raise ValueError("验收标识无效")
    return value


def _ratio(count: float, total: float) -> float | None:
    """分母缺失不输出伪零分。"""
    return count / total if total else None


@dataclass
class _Data:
    """单个指标和分层的逐秒观察、事件清单及人工复核的交接关系。"""

    samples: dict[int, tuple[float, float]] = field(default_factory=dict)
    events: dict[str, list[Span]] = field(default_factory=dict)
    links: dict[str, str | None] = field(default_factory=dict)

    def add(self, metric: str, row: Row, at: float) -> None:
        """同一秒或交接案例只允许一条确定结果，事件则允许多人同时发生。"""
        kind = _id(row.get("kind"))
        if metric == "link":
            case = _id(row.get("case"))
            if kind != "link" or case in self.links or "match" not in row:
                raise ValueError("跨镜案例重复或缺少明确结论")
            self.links[case] = None if row["match"] is None else _id(row["match"])
        elif kind == "sample":
            valid = _positive(row.get("valid", 1))
            if not at.is_integer() or int(at) in self.samples or valid > 1:
                raise ValueError("逐秒观测重复或有效时长超界")
            count = _positive(row.get("count")) if valid and metric != "door" else 0.0
            self.samples[int(at)] = valid, count
        elif kind in EVENTS[metric]:
            duration = _positive(row.get("seconds", 0))
            if kind in {"visible", "dwell"} and ("seconds" not in row or at < duration):
                raise ValueError("缺少可核对的起止时间")
            self.events.setdefault(kind, []).append((at, duration))
        else:
            raise ValueError("验收项与事件不符")


@dataclass
class _Group:
    """相同逻辑项与场景共享计分分母，窗口允许不连续。"""

    kind: str
    planned: int = 0
    truth: _Data = field(default_factory=_Data)
    observed: _Data = field(default_factory=_Data)


def _match(reference: list[Span], observed: list[Span], segment: bool) -> list[tuple[int, int]]:
    """稀疏一对一分配。优先最大匹配数，再最小化时间偏差或最大化时段交并比。"""
    if not reference or not observed:
        return []
    from scipy.sparse import coo_matrix
    from scipy.sparse.csgraph import min_weight_full_bipartite_matching

    n, m = len(reference), len(observed)
    times = [t for t, _ in observed]
    # 每个真值有一个独占拒配位置。代价大于全部可行边代价之和。
    rows, cols, costs = list(range(n)), list(range(m, m+n)), [float(2*n + 1)] * n
    for i, (at, length) in enumerate(reference):
        # IoU >= 0.5 时，结束点最多晚一个真值时长。
        radius = length if segment else 1.0
        for j in range(bisect_left(times, at - radius), bisect_right(times, at + radius)):
            end, duration = observed[j]
            cost = abs(end - at)
            if segment:
                intersection = max(0.0, min(at, end) - max(at - length, end - duration))
                union = length + duration - intersection
                overlap = intersection / union if union > 0 else float(at == end)
                if overlap < 0.5:
                    continue
                cost = 1 - overlap
            rows.append(i)
            cols.append(j)
            costs.append(1 + cost)
    matrix = coo_matrix((costs, (rows, cols)), shape=(n, n + m)).tocsr()
    r, c = min_weight_full_bipartite_matching(matrix)
    return [(i, j) for i, j in zip(r.tolist(), c.tolist(), strict=True) if j < m]


def _rates(hits: int, expected: int, counted: int) -> Row:
    """给出原始分子分母，拒判和未覆盖的真实事件也进入全时段召回分母。"""
    return {"matched": hits, "truth": expected, "observed": counted, "missed": expected - hits,
            "extra": counted - hits, "precision": _ratio(hits, counted), "recall": _ratio(hits, expected)}


def _events(truth: _Data, observed: _Data, kind: str, common: list[int]) -> Row:
    """先按整段做一对一匹配，独立报告可比秒上的 WAPE 和完整时长误差。"""
    segment = kind in ("visible", "dwell")
    expected, counted = truth.events.get(kind, []), observed.events.get(kind, [])

    def comparable(pair: Span) -> bool:
        """不得跨无效时段匹配，缺测处的人工真值继续留在总分母。"""
        at, length = pair
        first, last = math.floor(at - length if segment else at), math.floor(at)
        return bisect_right(common, last) - bisect_left(common, first) == last - first + 1

    ref = sorted(filter(comparable, expected))
    obs = sorted(filter(comparable, counted))
    matches = _match(ref, obs, segment)
    result = _rates(len(matches), len(expected), len(counted))
    result.update(uncovered=len(expected)-len(ref), scored_recall=_ratio(len(matches), len(ref)),
                  scored_precision=_ratio(len(matches), len(obs)))
    if segment:
        errors = sorted(abs(ref[i][1] - obs[j][1]) for i, j in matches)
        result.update(p50_abs_seconds=median(errors) if errors else None,
                      p90_abs_seconds=errors[math.ceil(len(errors)*.9)-1] if errors else None,
                      truncated=sum(len(observed.events.get(k, [])) for k in ("left", "right", "both")))
    else:
        manual = Counter(int(at) // 900 for at, _ in ref)
        automatic = Counter(int(at) // 900 for at, _ in obs)
        error = sum(abs(automatic[b] - manual[b]) for b in manual.keys() | automatic.keys())
        result.update(wape=_ratio(error, len(ref)), absolute_count_error=error,
                      empty_false_positives=sum(n for b, n in automatic.items() if not manual[b]),
                      cross_bucket_matches=sum(int(ref[i][0]) // 900 != int(obs[j][0]) // 900
                                               for i, j in matches))
    return result


def _links(truth: dict[str, str | None], observed: dict[str, str | None]) -> Row:
    """用独立复核的临时案例号评分，分开统计无对应人误配、明确拒配和漏行。"""
    if observed.keys() - truth.keys():
        raise ValueError("交接案例缺少人工真值")
    accepted = {k for k in observed if observed[k] is not None}
    positive = {k for k in truth if truth[k] is not None}
    if (len({observed[k] for k in accepted}) != len(accepted)
            or len({truth[k] for k in positive}) != len(positive)):
        raise ValueError("同一临时抵达片段不能分配给多个交接案例")
    result = _rates(sum(truth[k] == observed[k] for k in accepted), len(positive), len(accepted))
    result.update(cases=len(truth), missing_cases=len(truth) - len(observed),
                  case_coverage=_ratio(len(observed), len(truth)),
                  rejected=len(observed) - len(accepted), reject_rate=_ratio(len(observed) - len(accepted), len(observed)),
                  false_matches=len(accepted - positive),
                  unmatched_false_rate=_ratio(len(accepted - positive), len(truth) - len(positive)))
    return result


def _report(group: _Group) -> Row:
    """保留计划分母，单独报告可比时间、覆盖和行为误差，不自动签发现场通过结论。"""
    truth, observed = group.truth, group.observed
    if group.kind == "link":
        return _links(truth.links, observed.links)
    weights = {t: min(sample[0], observed.samples[t][0]) for t, sample in truth.samples.items()
               if t in observed.samples and sample[0] and observed.samples[t][0]}
    common = sorted(weights)
    valid = sum(pair[0] for pair in observed.samples.values())
    scored = sum(weights.values())
    row: Row = {"planned_seconds": group.planned, "valid_seconds": valid,
                "coverage": valid / group.planned, "scored_seconds": scored,
                "scored_coverage": scored / group.planned,
                "missing_rows": group.planned - len(observed.samples)}
    if group.kind == "door":
        row["uncertain"] = len(observed.events.get("uncertain", []))
        for direction in ("in", "out"):
            row[direction] = _events(truth, observed, direction, common)
    else:
        difference = {t: (observed.samples[t][1] - truth.samples[t][1]) * w for t, w in weights.items()}
        row.update(mae=_ratio(sum(map(abs, difference.values())), scored),
                   person_seconds_bias=sum(difference.values()) if scored else None,
                   empty_false_seconds=sum(weights[t] for t in common
                                           if truth.samples[t][1] == 0 and observed.samples[t][1] > 0))
        for metric in (("visible",) if group.kind == "view" else ("enter", "dwell")):
            row[metric] = _events(truth, observed, metric, common)
    return row


def score(plan: Iterable[Row], truth: Iterable[Row], observed: Iterable[Row]) -> list[Row]:
    """按每个逻辑项汇总并输出各场景结果，禁止未计划的行或重叠的计划窗口。"""
    windows: dict[str, list[tuple[int, int, str]]] = {}
    groups: dict[tuple[str, str], _Group] = {}
    for row in plan:
        key, kind = _id(row.get("key")), _id(row.get("kind"))
        start, end = row.get("start"), row.get("end")
        stratum = _id(row.get("stratum", "all"))
        if (kind not in (*EVENTS, "link") or type(start) is not int or type(end) is not int
                or not 0 <= start < end):
            raise ValueError("计划能力或时间范围无效")
        windows.setdefault(key, []).append((start, end, stratum))
        for name in {stratum, "all"}:
            group = groups.setdefault((key, name), _Group(kind))
            if group.kind != kind:
                raise ValueError("同一项存在冲突的统计用途")
            group.planned += end - start
    if not windows:
        raise ValueError("需要独立验收计划")
    for items in windows.values():
        items.sort()
        if any(prev[1] > curr[0] for prev, curr in pairwise(items)):
            raise ValueError("计划窗口重叠")
    for source, manual in ((truth, True), (observed, False)):
        for row in source:
            key = _id(row.get("key"))
            at = _positive(row.get("at"))
            intervals = windows.get(key, [])
            index = bisect_right(intervals, (math.floor(at), math.inf, "")) - 1
            if index < 0 or at >= intervals[index][1]:
                raise ValueError("事件或采样不属于计划窗口")
            for name in {intervals[index][2], "all"}:
                group = groups[key, name]
                (group.truth if manual else group.observed).add(group.kind, row, at)
    return [{"key": key, "kind": group.kind, "stratum": name, **_report(group)}
            for (key, name), group in sorted(groups.items())]


def _read(path: Path) -> Iterable[Row]:
    """读取单次封闭试验的 JSON 数组或每行一条的 JSONL 清单。"""
    with path.open(encoding="utf-8") as source:
        if path.suffix == ".jsonl":
            records = (json.loads(line) for line in source if line.strip())
        else:
            records = json.load(source)
            if not isinstance(records, list):
                raise TypeError("清单须为 JSON 数组或 .jsonl 文件")
        for row in records:
            if not isinstance(row, dict):
                raise TypeError("清单中的记录必须是 JSON 对象")
            yield row


def main() -> None:
    """从三份本地文件生成去标识化验收摘要。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("plan", type=Path, help="独立的区域键、能力、试验起止 UTC 秒和场景分层")
    parser.add_argument("truth", type=Path, help="人工逐秒观测、事件与交接复核清单")
    parser.add_argument("observed", type=Path, help="回放逐秒观测、事件与交接判断，格式与真值一致")
    args = parser.parse_args()
    try:
        result = score(_read(args.plan), _read(args.truth), _read(args.observed))
    except (ImportError, OSError, TypeError, ValueError, OverflowError) as exc:
        parser.error(str(exc))
    print(json.dumps(result, ensure_ascii=False, allow_nan=False, indent=2))


if __name__ == "__main__":
    main()
