"""门店互联 M0–M6 操作入口，按需加载 WebRTC，发证与配对无需安装媒体依赖。"""

import argparse
import os
import sys
import traceback
from pathlib import Path

from paho.mqtt.client import WebsocketConnectionError

from .checks import Matrix, authentication, m0, preferred, report, wait_for_kick
from .credentials import Account, generate
from .enrollment import enroll
from .pair_cli import run_pair
from .transport import Failure, Route


def _execute(args: argparse.Namespace) -> None:
    """启动前冻结传输配置，混合网络矩阵由 A/C 走 TLS、B 走 WSS。

    :param args: 严格解析的操作参数，命令行仅传账户文件路径。
    """
    if args.action == "generate":
        generate(args.output, Account.read(args.rotate) if args.rotate else None)
        report("generated", count=1 if args.rotate else 3)
        return
    tcp = Route(args.ca, via=args.tcp_via, local=args.local)
    wss = Route(args.ca, wss=True, via=args.wss_via, local=args.local)
    report(
        "start",
        action=args.action,
        local=args.local,
        tcp_forward=tcp.via is not None,
        wss_forward=wss.via is not None,
    )
    if args.action == "acl":
        Matrix(
            tcp, wss, Account.read(args.a), Account.read(args.b), Account.read(args.c)
        ).run()
        return
    account = Account.read(args.account) if args.action != "tls" else None
    if args.action == "preferred" and account is not None:
        preferred(tcp, account, wss_via=wss.via)
        return
    if args.action == "watch":
        if account is None or not 10 <= args.seconds <= 900:
            raise ValueError("等待时间应为 10 至 900 秒")
        wait_for_kick(tcp, account, args.seconds)
        return
    for route in (tcp, wss):
        report("transport", protocol="WSS" if route.wss else "MQTTS", port=route.port)
        if args.action in ("tls", "m0"):
            m0(route, account)
        elif account is not None:
            authentication(route, account, denied=args.action == "denied")


def main() -> int:
    """执行单次有界验收，未通过返回非零值，所有输出均排除敏感输入。

    :return: 操作退出码。
    """
    os.umask(0o077)
    if sys.argv[1:2] == ["enroll"]:
        return enroll(sys.argv[2:])
    parser = argparse.ArgumentParser(
        description="门店互联 M0–M6，另见 enroll --help、pair --help、direct --help 和 fleet --help"
    )
    actions = parser.add_subparsers(dest="action", required=True)
    generate_cmd = actions.add_parser(
        "generate", help="生成实验账户 CSV 或单账户新密码 CSV"
    )
    generate_cmd.add_argument("output", type=Path)
    generate_cmd.add_argument("--rotate", type=Path, metavar="ACCOUNT")
    for action, description in (
        ("tls", "仅校验两端口证书与反例"),
        ("m0", "双协议登录与拒绝验证"),
        ("acl", "对专用测试部署执行三账户隔离矩阵"),
        ("preferred", "验证 8883 优先与网络不可达时的单次 WSS 备用登录"),
        ("login", "验证双端口成功登录"),
        ("denied", "核实双端口都明确拒绝旧凭据"),
        ("watch", "观察测试会话被踢及旧密码遭拒"),
    ):
        cmd = actions.add_parser(action, help=description)
        cmd.add_argument("--ca", required=True, type=Path)
        cmd.add_argument(
            "--local", action="store_true", help="仅连接 localhost 测试 Broker"
        )
        cmd.add_argument(
            "--tcp-via", type=int, metavar="PORT", help="MQTTS 本机回环转接端口"
        )
        if action != "watch":
            cmd.add_argument(
                "--wss-via", type=int, metavar="PORT", help="WSS 本机回环转接端口"
            )
        else:
            cmd.set_defaults(wss_via=None)
            cmd.add_argument("--seconds", type=int, default=600)
        if action == "acl":
            for node in "abc":
                cmd.add_argument(node, type=Path)
        elif action != "tls":
            cmd.add_argument("account", type=Path)
    try:
        if sys.argv[1:2] == ["fleet"]:
            from .fleet import run_fleet

            return run_fleet(sys.argv[2:])
        if sys.argv[1:2] == ["direct"]:
            from .direct import run_direct

            return run_direct(sys.argv[2:])
        if sys.argv[1:2] == ["pair"]:
            run_pair(sys.argv[2:])
            return 0
        args = parser.parse_args()
        _execute(args)
    except (EOFError, KeyboardInterrupt):
        report("cancelled")
        return 1
    except Failure as exc:
        report("failed", reason=str(exc))
        return 1
    except (OSError, ValueError, WebsocketConnectionError) as exc:
        report("failed", reason=type(exc).__name__)
        return 1
    except (RuntimeError, TypeError, LookupError, OverflowError, AssertionError) as exc:
        frames = traceback.extract_tb(exc.__traceback__)[-5:]
        report(
            "unexpected",
            reason=type(exc).__name__,
            frames=" ".join(f"{frame.name}@{frame.lineno}" for frame in frames),
        )
        return 1
    report("done", action=args.action)
    return 0


if __name__ == "__main__":
    sys.exit(main())
