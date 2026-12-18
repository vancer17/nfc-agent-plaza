"""门店客流本地命令。采集分析、回放、标定与本机验收上报均需显式选择。"""

import argparse
import fcntl
import json
import logging
import os
import sqlite3
import sys
import time
from contextlib import ExitStack
from pathlib import Path

from camera_edge.client import request
from camera_edge.config import private_dir, read_private
from camera_edge.decoder import MAX_AGE_NS

from .config import Plan, load_plan
from .delivery import receiver, send
from .engine import Engine
from .frames import replay, subscribed, synthetic
from .inference import Detector
from .maintenance import camera_access
from .service import serve
from .store import Store


def arguments() -> argparse.Namespace:
    """所有资源路径只在入口解析。脱离实时服务的回放必须另选数据库。"""
    home = Path.home()
    runtime = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}")) / "nfc-camera-edge"
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=home / ".config/nfc-camera-edge/traffic.json")
    parser.add_argument("--model", type=Path,
                        default=home / ".local/share/nfc-camera-traffic/models/person-detection-retail-0013.xml")
    parser.add_argument("--db", type=Path)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="检查配置、加载 CPU 检测器并验证固定模型")
    for name in ("serve", "preview"):
        sub = commands.add_parser(name)
        sub.add_argument("--runtime", type=Path, default=runtime)
        if name == "preview":
            sub.add_argument("channel")
    for name in ("synthetic", "replay"):
        sub = commands.add_parser(name)
        sub.add_argument("input", type=Path)
        sub.add_argument("--audit", type=Path, help="仅离线验收，独立新建逐秒 JSONL 文件")
    for name in ("query", "export"):
        sub = commands.add_parser(name)
        sub.add_argument("--start", type=int)
        sub.add_argument("--end", type=int)
    for name in ("receive", "send"):
        sub = commands.add_parser(name)
        sub.add_argument("--secret", type=Path, required=True)
        sub.add_argument("--port", type=int, required=True)
        if name == "receive":
            sub.add_argument("--until", type=int, required=True)
    return parser.parse_args()


def _delivery(args: argparse.Namespace, plan: Plan, db: Path) -> None:
    """限速补传已聚合的结果，密钥从私有文件取得，不进入命令行。"""
    secret = read_private(args.secret)
    token = secret.get("token")
    if not isinstance(token, str) or not 1 <= args.port <= 65535:
        raise ValueError("密钥或端口无效")
    if args.command == "receive":
        end = plan.scheduled_end()
        if not args.db or not time.time() < args.until or args.until < end:
            raise ValueError("需独立验收库及有效的补传截止时间")
        with receiver(db, token, plan.shop, plan.gateway, set(plan.channels),
                      plan.start, args.until, args.port, observed_end=end) as server:
            server.timeout = 1
            while time.time() < args.until:
                server.handle_request()
        return
    with Store(db, plan.shop, plan.gateway) as store:
        sent = 0
        for _ in range(30):
            if not store.pending():
                break
            sent += send(store, args.port, token)
            if store.pending():
                time.sleep(1)
        print(json.dumps({"confirmed": sent, "pending": store.pending()}))


def _preview(args: argparse.Namespace, plan: Plan) -> None:
    """预览只取所选通道的单帧，并在交付给本机窗口前再次核验授权。"""
    from .calibration import preview

    private_dir(args.runtime)
    if args.channel not in plan.channels or not plan.active(time.time()):
        raise PermissionError("通道或时段未授权")
    channel = plan.channels[args.channel]
    meta, pixels = request(args.runtime, channel.key)
    now = time.monotonic_ns()
    frame = subscribed(channel, meta, pixels, now)
    if (now - frame.received > MAX_AGE_NS or not plan.active(frame.utc)
            or not plan.active(time.time()) or load_plan(args.config) != plan):
        raise PermissionError("预览帧过期或授权已变更")

    def allowed() -> bool:
        """窗口保持打开期间定期核对本机授权，变更后关闭。"""
        return plan.active(time.time()) and load_plan(args.config) == plan

    preview(channel, pixels, expires_at=plan.end, allowed=allowed)


def run(args: argparse.Namespace) -> None:
    """在独占分析写锁下消费计划。查询与补传可与分析并行，离线验收库必须为空。"""
    plan = load_plan(args.config)
    if args.command == "preview":
        return _preview(args, plan)
    if args.command == "check":
        from .association import Association
        Detector(args.model)
        if plan.route:
            Association(plan.route)
        print(json.dumps({"mode": plan.mode, "channels": {k: v.kinds for k, v in plan.channels.items()},
                          "association": bool(plan.route)}))
        return
    default = Path.home() / ".local/state/nfc-camera-traffic/traffic.sqlite"
    db = args.db or default
    private_dir(db.parent, create=True)
    if db.is_symlink():
        raise ValueError("数据库不能为符号链接")
    if args.command in ("query", "export", "send") and not db.is_file():
        raise FileNotFoundError("所选统计库不存在")
    if args.command == "receive" and db.resolve() == default.resolve():
        raise ValueError("验收接收端必须使用独立数据库")
    if args.command in ("send", "receive"):
        return _delivery(args, plan, db)
    offline = args.command in ("replay", "synthetic")
    if offline:
        plan.scheduled_end()
    if offline and (db.resolve() == default.resolve() or db.exists()):
        raise ValueError("离线验收需指定全新的独立 --db")
    with ExitStack() as stack:
        if args.command == "serve":
            stack.enter_context(camera_access(args.runtime, args.config, plan))
        if args.command not in ("query", "export"):
            lock = stack.enter_context(db.with_name(db.name + ".lock").open("ab"))
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        store = stack.enter_context(Store(db, plan.shop, plan.gateway))
        if args.command in ("query", "export"):
            end = args.end if args.end is not None else (plan.end or int(time.time()) + 1)
            # 连续运行的查询默认取最近一小时，显式时间或原有限时计划保持原口径。
            start = args.start if args.start is not None else (
                plan.start if plan.end is not None else max(plan.start, end - 3600))
            if args.command == "query":
                print(json.dumps(store.rows(start, end), ensure_ascii=False))
            else:
                store.export(start, end, sys.stdout)
            return
        if args.command == "serve":
            result = serve(plan, store, Detector(args.model), args.config, args.runtime)
        else:
            audit = stack.enter_context(args.audit.open("x", encoding="utf-8")) if args.audit else None
            boxes = args.command == "synthetic"
            engine = Engine(plan, store, None if boxes else Detector(args.model), audit)
            for sample in (synthetic if boxes else replay)(plan, args.input):
                engine.push(sample)
            engine.finish(plan.scheduled_end())
            result = engine.status()
        print(json.dumps(result, ensure_ascii=False))


if __name__ == "__main__":
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO)
    try:
        run(arguments())
    except (OSError, ValueError, TypeError, RuntimeError, ImportError, sqlite3.Error) as exc:
        logging.getLogger(__name__).error("客流命令失败 (%s) %s", type(exc).__name__, exc)
        sys.exit(1)
