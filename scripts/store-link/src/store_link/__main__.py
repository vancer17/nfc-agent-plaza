"""互联服务本机启动入口。工作台经受限 Unix Socket 管理，停用时不创建任何 IP 监听。"""

import argparse
import asyncio
import fcntl
import logging
import os
import signal
from pathlib import Path

from plaza_mqtt import Route

from .config import Settings
from .ipc import serve
from .service import Service


async def main() -> None:
    """按本机管理员指定的固定身份与路径启动服务。"""
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("root", "device", "pin", "status", "membership", "ca", "socket"):
        parser.add_argument("--" + name, required=True, type=Path)
    parser.add_argument("--traffic", type=Path)
    parser.add_argument("--traffic-uid", type=int)
    parser.add_argument("--web-uid", required=True, type=int)
    parser.add_argument("--owner", required=True)
    parser.add_argument("--stun")
    parser.add_argument("--wss", action="store_true")
    parser.add_argument(
        "--local", action="store_true", help="使用已签发的 localhost 隔离部署"
    )
    args = parser.parse_args()
    if (
        any(isinstance(v, Path) and not v.is_absolute() for v in vars(args).values())
        or args.web_uid <= 0
    ):
        parser.error("需要绝对路径和 Web 服务非特权用户")
    cfg = Settings(
        args.root,
        args.device,
        args.pin,
        args.status,
        args.membership,
        Route(args.ca, wss=args.wss, local=args.local),
        args.owner,
        args.socket,
        args.web_uid,
        args.traffic,
        args.traffic_uid,
        args.stun,
    )
    cfg.secure()
    stop = asyncio.Event()
    for action in (signal.SIGINT, signal.SIGTERM):
        asyncio.get_running_loop().add_signal_handler(action, stop.set)
    with (cfg.root / "service.lock").open("a") as file:
        fcntl.flock(file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        await serve(Service(cfg), stop)


if __name__ == "__main__":
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(name)s %(message)s")
    logging.getLogger("aioice").setLevel(logging.WARNING)
    asyncio.run(main())
