"""门店本地 CLI。只输出固定健康字段与验收统计，地址明细须显式请求，禁止把令牌或视频写入终端。"""

import argparse
import asyncio
import json
import logging
import os
import sys
import time
from pathlib import Path

import av

from .archive import verify
from .client import request
from .config import (
    bind,
    check_gateway,
    inspect_bindings,
    load_settings,
    private_dir,
    revoke,
)
from .observe import observe
from .operations import prepare
from .policy import capacity, cpu_percent, cpu_ticks, p95
from .recovery import diagnose
from .service import serve


def arguments() -> argparse.Namespace:
    """将部署路径和本地管理命令集中在同一入口。"""
    runtime = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--home", type=Path, default=Path.home() / ".config/nfc-camera-edge")
    parser.add_argument("--runtime", type=Path, default=runtime / "nfc-camera-edge")
    parser.add_argument("--gateway", type=Path, default=Path(sys.executable).parent / "go2rtc")
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("check", help="离线检查依赖、授权与通道配置")
    commands.add_parser("serve", help="启动纯 CPU 服务")
    commands.add_parser("status", help="查看本机服务状态")
    diagnosis = commands.add_parser("diagnose", help="核对已登记米家设备清单、选路与规则，不取流、不改绑定")
    diagnosis.add_argument("channel")
    diagnosis.add_argument("--details", action="store_true", help="在本机私有终端显示本路地址及规则差异")
    provision = commands.add_parser("bind", help="按已登记的通道导入私有文件")
    provision.add_argument("channel")
    provision.add_argument("source", type=Path)
    provision.add_argument("--replace", action="store_true")
    staged = commands.add_parser("prepare", help="为预登记机位签发一次性设备接入码")
    staged.add_argument("channel")
    staged.add_argument("source", type=Path)
    commands.add_parser("revoke", help="撤销本地绑定").add_argument("channel")
    monitor = commands.add_parser("observe", help="按独立时间窗验收各通道及其共同可用率")
    monitor.add_argument("--seconds", type=int, default=60)
    monitor.add_argument("--progress-every", type=int, help="每隔指定秒数向标准错误输出一行累计进度 JSON")
    monitor.add_argument("--channel", action="append", help="仅观察指定通道，可重复")
    baseline = commands.add_parser("assess", help="在未运行视觉服务时测量本机 CPU 基线")
    baseline.add_argument("--seconds", type=int, default=60)
    commands.add_parser("verify", help="验证已封存的视频分片").add_argument("path", type=Path)
    return parser.parse_args()


def assess(seconds: int) -> dict[str, object]:
    """按一秒采样系统总占用，给出业务负载之外可分配的预算。"""
    if not 1 <= seconds <= 86400:
        raise ValueError("基线采样时长需在 1 到 86400 秒内")
    values = []
    before = cpu_ticks()
    for _ in range(seconds):
        time.sleep(1)
        current = cpu_ticks()
        values.append(cpu_percent(before, current))
        before = current
    return capacity(Path("/proc/cpuinfo").read_text(), os.cpu_count() or 1, round(p95(values), 2))


def run(args: argparse.Namespace) -> dict[str, object]:
    """根据命令装配最少依赖，离线检查和导入均不连接设备。"""
    if args.command == "status":
        private_dir(args.runtime)
        return request(args.runtime)[0]
    if args.command == "assess":
        return assess(args.seconds)
    if args.command == "verify":
        return verify(args.path)
    config = load_settings(args.home)
    if args.command == "diagnose":
        return asyncio.run(diagnose(config, args.gateway, args.channel, args.details))
    if args.command == "prepare":
        return {"channel": args.channel, "code": prepare(config, args.channel, args.source)}
    if args.command == "bind":
        bind(config, args.channel, args.source, args.replace)
        return {"bound": args.channel}
    if args.command == "revoke":
        revoke(config, args.channel)
        return {"revoked": args.channel}
    if args.command == "observe":
        keys = args.channel or list(config.channels)
        if not set(keys) <= config.channels.keys():
            raise ValueError("未知通道")
        def progress(snapshot: dict[str, object]) -> None:
            """进度按行即时写入标准错误，标准输出保留最终验收报告。"""
            print(json.dumps(snapshot, ensure_ascii=False, separators=(",", ":")), file=sys.stderr, flush=True)

        return observe(args.runtime, {key: config.channels[key].fps for key in keys}, args.seconds,
                       sources={key: config.channels[key].source_id for key in keys},
                       progress_every=args.progress_every, on_progress=progress)
    if args.command == "check":
        check_gateway(args.gateway)
        states = {key: access.state for key, access in inspect_bindings(config).items()}
        return {"ok": set(states.values()) <= {"bound", "unbound"}, "av": av.__version__,
                "cpu_only": True, "channels": states, "archive": config.archive is not None}
    asyncio.run(serve(config, args.gateway.absolute(), args.runtime))
    return {"stopped": True}


def main() -> int:
    """把明确失败映射为可靠退出码，保留脱敏错误类别。"""
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    args = arguments()
    try:
        result = run(args)
    except (ValueError, TypeError, OSError, RecursionError) as exc:
        print(f"{args.command} 失败（{type(exc).__name__}），请核对配置、权限和服务状态", file=sys.stderr)
        return 2
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 1 if result.get("passed") is False or result.get("ok") is False else 0


if __name__ == "__main__":
    raise SystemExit(main())
