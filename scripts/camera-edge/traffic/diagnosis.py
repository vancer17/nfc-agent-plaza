"""B1 经营诊断专用的本机只读端点。与门店互联的单窗协议隔离。"""

import json
import re
import sqlite3
import time

from .diagnosis_store import history
from .sharing import run_endpoint
from .sharing_store import SharingStore, SourceInvalid, unique_fields

_WEEK = 7 * 86400  # 本期与上期的 UTC 起点间隔，单位为秒。


def answer(store: SharingStore, line: bytes) -> dict[str, object]:
    """只接受本机工作台按 B1 口径构造的同期请求，拒绝未来及超长窗口。

    :param store: 启动时绑定的本机只读仓储。
    :param line: 已核对工作台 UID 的单行 UTF-8 JSON。
    :returns: 授权范围内的聚合行或不含内部细节的错误码。
    """
    try:
        data = json.loads(line.decode("utf-8"), object_pairs_hook=unique_fields)
        if not isinstance(data, dict) or data.keys() != {"op", "owner", "shop", "start", "end", "doors"}:
            raise SourceInvalid
        owner, shop, doors = data["owner"], data["shop"], data["doors"]
        start, end = data["start"], data["end"]
        if (data["op"] != "diagnosis" or not isinstance(owner, str)
                or not 1 <= len(owner) <= 256 or not owner.isprintable()
                or not isinstance(shop, str) or not re.fullmatch("[A-Za-z0-9_-]{1,90}", shop)
                or not isinstance(doors, list) or len(doors) > 64
                or not all(isinstance(key, str) and re.fullmatch("[a-z][a-z0-9_-]{0,47}", key) for key in doors)
                or len(doors) != len(set(doors))
                or type(start) is not int or type(end) is not int or not _WEEK <= start <= end <= int(time.time())
                or end - start > _WEEK):
            raise SourceInvalid
        periods = {"previous": (start - _WEEK, end - _WEEK), "current": (start, end)}
        return {"shop": shop, "start": start, "end": end, "rows": history(store, owner, shop, set(doors), periods)}
    except (SourceInvalid, PermissionError):
        return {"error": "source_invalid"}
    except (ValueError, TypeError, KeyError, OverflowError, RecursionError, sqlite3.Error, OSError):
        return {"error": "unavailable"}


if __name__ == "__main__":
    run_endpoint(answer, __doc__)
