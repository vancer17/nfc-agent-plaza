"""B1 invokes unmodified POI routines from ShaoRoy/site-selection-skill v2.10.79.
Source: scripts/site_core.py at d9414136b3034fe517ecf7c7213dee4b0c5a94d0.
The entry point below returns candidate row pairs for B1's identity checks.
Apache-2.0. See LICENSE and NOTICE.
"""
import itertools
import json
import math
import sys


def haversine_m(a1, o1, a2, o2):
    R = 6371000.0
    p1, p2 = math.radians(a1), math.radians(a2)
    dp, dl = p2 - p1, math.radians(o2 - o1)
    h = math.sin(dp / 2) ** 2 + math.cos(p1) * math.cos(p2) * math.sin(dl / 2) ** 2
    return 2 * R * math.asin(math.sqrt(h))


def _num(v):
    try:
        return float(v)
    except (TypeError, ValueError):
        return None


def _dice(a, b):
    a, b = a or "", b or ""
    if not a or not b:
        return 0.0
    sa = {a[i:i + 2] for i in range(max(1, len(a) - 1))}
    sb = {b[i:i + 2] for i in range(max(1, len(b) - 1))}
    inter = len(sa & sb)
    return 2 * inter / (len(sa) + len(sb)) if (len(sa) + len(sb)) else 0.0


def dedupe(pois, keyword="", whitelist=None):
    import re
    kept, dropped, merged = [], [], []
    def name_of(p):
        return str(p.get("name") or p.get("title") or "")
    def cat_of(p):
        return str(p.get("type") or p.get("category") or "")
    for p in pois:
        lat = _num(p.get("lat")); lng = _num(p.get("lng"))
        if lat is None or lng is None:
            loc = p.get("location")
            if isinstance(loc, dict):
                lat, lng = _num(loc.get("lat")), _num(loc.get("lng"))
        if lat is None or lng is None:
            dropped.append({"name": name_of(p), "reason": "无坐标"})
            continue
        if whitelist:
            blob = f"{name_of(p)} {cat_of(p)}"
            if not re.search(whitelist, blob):
                dropped.append({"name": name_of(p), "reason": "类目不在白名单"})
                continue
        dup = None
        for q in kept:
            d = haversine_m(lat, lng, q["lat"], q["lng"])
            same = name_of(p) == name_of(q)
            if same and d <= 50:
                dup = q; break
            # q["name"] 是字符串，name_of() 要 dict —— 传 q["name"] 会 AttributeError
            # （只有「两个不同名、距离≤30m、dice≥0.6」时才触发，selftest 恰好绕过）
            if d <= 30 and _dice(name_of(p), name_of(q)) >= 0.6:
                dup = q; break
        rec = {"name": name_of(p), "lat": lat, "lng": lng, "type": cat_of(p)}
        if dup:
            merged.append({"name": rec["name"], "into": dup["name"]})
        else:
            kept.append(rec)
    return {"raw": len(pois), "effective": len(kept), "dropped": dropped, "merged": merged, "pois": kept}


def candidate_pairs(rows):
    """记录每对被上游判为重复的行，让调用方随后核对供应方 ID 和楼层。"""
    result = []
    for first, second in itertools.combinations(range(len(rows)), 2):
        if dedupe([rows[first], rows[second]])["merged"]:
            result.append([first, second])
    return result


if __name__ == "__main__":
    json.dump(candidate_pairs(json.load(sys.stdin)), sys.stdout)
