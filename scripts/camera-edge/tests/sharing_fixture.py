"""门店互联测试夹具，仅在新建的私有目录生成可复核的 R1 来源。

沿用 P1 原写入器，不启动摄像头、不生成登录凭据，测试机位地址只供格式校验。
"""

import argparse
import json
import os
import secrets
import sqlite3
import time
from contextlib import closing
from pathlib import Path

from traffic import WINDOW, Event, Store, load_plan


def seconds(root: Path, first: int, until: int, *, valid: float = 1., entries: int = 0) -> None:
    """通过 P1 事务按秒写入合成观测，每窗前几秒各有一次进店。

    :param root: 临时配置及仓储目录。
    :param first: 首个 UTC 秒。
    :param until: 不包含的末秒。
    :param valid: 每个测试秒的有效比例。
    :param entries: 每个完整窗口的进店次数。
    """
    plan = load_plan(root / "traffic.json")
    channel = plan.channels["front"]
    with Store(root / "traffic.sqlite", plan.shop, plan.gateway) as store:
        store.bind(channel.key, channel.revision, channel.fingerprint, plan.start)
        store.label(channel.key)
        for second in range(first, until):
            events = [Event("main", "in", second + .1)] if second % WINDOW < entries else []
            store.write(channel.key, channel.version, second, str(second), channel.kinds,
                        valid=valid, supplied=bool(valid), events=events)


def seed(root: Path, start: int, *, end: int | None = None, owner: str = "demo-merchant",
         origin: str = "https://a.test", shop: str = "shop_a", queue: bool = False) -> None:
    """新建 A2 组织、监控绑定、门店和一条门线，不覆盖已有文件。

    :param root: 调用者提供的空私有目录。
    :param start: 客流计划起点，UTC 秒。
    :param end: 提供后改用限时计划。
    :param owner: 测试组织标识。
    :param origin: 仅用于匹配主体及绑定的本机站点。
    :param shop: 经营库门店编号。
    :param queue: 同一测试门线是否附带一个非共享的分析区域。
    """
    if not root.is_absolute() or root.is_symlink() or root.stat().st_uid != os.getuid() or (
            root.stat().st_mode & 0o077 or any(root.iterdir())):
        raise ValueError("需新建本账号私有的空目录")
    door = {"key": "main", "line": [[.5, .25], [.5, .75]],
            "outside": [[0, 0], [0, 1], [.42, 1], [.42, 0]],
            "inside": [[.58, 0], [.58, 1], [1, 1], [1, 0]]}
    front = {"id": "front", "source_id": "camera-a"}
    zones = [{"key": "queue", "polygon": door["inside"]}] if queue else []
    plan = {"shop": "sample", "gateway": "local", "start": start,
            **({"mode": "continuous"} if end is None else {"end": end}),
            "channels": [dict(front, authorized=True, label="正门", size=[1280, 720], revision=1, door=door, zones=zones)]}
    for filename, data in (("traffic.json", plan), ("edge.json", {"channels": [front]}),
                           ("front.source.json", {"kind": "rtsp", "url": "rtsp://127.0.0.1:8554/test"})):
        path = root / filename
        with path.open("x") as stream:
            path.chmod(0o600)
            json.dump(data, stream)
    scope = {"shop": shop, "edgeShop": "sample", "gateway": "local", "socket": str(root / "monitor.sock"),
             "channels": ["front"], "heat": False, "manage": False, "install": False}
    for name in ("shops", "monitor", "traffic"):
        (root / f"{name}.sqlite").touch(mode=0o600, exist_ok=False)
    with closing(sqlite3.connect(root / "shops.sqlite")) as db, db:
        db.execute("CREATE TABLE shops(id TEXT PRIMARY KEY, owner TEXT, config TEXT NOT NULL)")
        db.execute("INSERT INTO shops VALUES (?,?,?)",
                   (shop, owner, json.dumps({"merchant": {"id": shop, "name": "示例门店"}})))
    with closing(sqlite3.connect(root / "monitor.sqlite")) as db, db:
        db.execute("CREATE TABLE account_organizations(owner TEXT PRIMARY KEY, origin TEXT UNIQUE)")
        db.execute("CREATE TABLE monitor_bindings(origin TEXT, shop TEXT, id TEXT UNIQUE, binding TEXT,"
                   " PRIMARY KEY (origin,shop))")
        db.execute("INSERT INTO account_organizations VALUES (?,?)", (owner, origin))
        db.execute("INSERT INTO monitor_bindings VALUES (?,?,?,?)",
                   (origin, shop, secrets.token_hex(16), json.dumps(scope)))
    seconds(root, start, start)


def main() -> None:
    """为跨服务测试准备最近两个已结束的五分钟整窗，每窗三次进店。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("directory", type=Path)
    parser.add_argument("--owner", default="demo-merchant")
    parser.add_argument("--origin", default="https://a.test")
    parser.add_argument("--shop", default="shop_a")
    args = parser.parse_args()
    until = int(time.time()) // WINDOW * WINDOW
    start = until - 2 * WINDOW
    seed(args.directory, start, owner=args.owner, origin=args.origin, shop=args.shop)
    seconds(args.directory, start, until, entries=3)


if __name__ == "__main__":
    main()
