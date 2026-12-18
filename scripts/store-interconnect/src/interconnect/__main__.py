"""P2-R0 本机验收入口。默认命令不发信，留存的本机开发授权需要显式选择。"""

import argparse
import asyncio
import imaplib
import logging
import resource
import sys
from pathlib import Path
from subprocess import SubprocessError

from deltachat_rpc_client import JsonRpcError

from .access import authenticate
from .credentials import authorize, read_grant
from .field import exchange
from .peer import Peer
from .providers import Provider, probe
from .status import StepFailure, report
from .trial import trial


def main() -> int:
    """区分公开能力探测、授权、鉴权、实投和无外网实验。

    :return: 所选试验通过时返回零，失败不回显原始异常或客户信息。
    """
    parser = argparse.ArgumentParser(description="AI 超市门店互联试验")
    commands = parser.add_subparsers(dest="mode", required=True)
    commands.add_parser("probe", help="无需登录，检查 QQ 和网易 163 的 TLS 与能力")
    commands.add_parser("stun", help="只检查一个指定 STUN 服务的公网映射").add_argument(
        "uri", metavar="stun:HOST:PORT"
    )
    commands.add_parser("authorize", help="授权两个测试邮箱").add_argument(
        "--save", action="store_true", help="留存本机开发授权"
    )
    for name, help_text in (
        ("login", "只检查登录与 IDLE"),
        ("live", "两个账号之间执行一次配对和纯数据查询"),
    ):
        commands.add_parser(name, help=help_text).add_argument(
            "--saved", action="store_true", help="显式使用已保存的开发授权"
        )
    field = commands.add_parser("field", help="两台受信主机手工交换 SDP 验证直连")
    field.add_argument("role", choices=["offer", "answer"])
    field.add_argument("directory", type=Path, help="本轮用户私有空目录")
    field.add_argument("--stun", metavar="stun:HOST:PORT")
    lab = commands.add_parser("lab", help="仅供隔离环境调用")
    lab.add_argument("--rounds", type=int, default=5)
    lab.add_argument("--scenario", choices=["idle", "poll"], default="idle")
    args = parser.parse_args()
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    # 外部库在连接断开时可能记录服务商原始响应。仅输出受控阶段报告。
    logging.disable()
    try:
        if args.mode == "probe":
            ok = True
            for provider in Provider:
                result = probe(provider)
                report("capabilities", **result)
                for protocol in ("imap", "smtp"):
                    endpoint = result[protocol]
                    if not isinstance(endpoint, dict) or not endpoint.get("ok"):
                        ok = False
            return 0 if ok else 1
        if args.mode == "field":
            asyncio.run(exchange(args.role, args.directory, args.stun))
            return 0
        if args.mode == "stun":
            try:
                count = asyncio.run(Peer(stun=args.uri).probe_stun())
            except ValueError:
                raise StepFailure("invalid_or_nonpublic_stun") from None
            except ConnectionError:
                raise StepFailure("no_public_candidate") from None
            report("stun", public_reflexive=count)
            return 0 if count else 1
        if args.mode == "authorize":
            authorize(saved=args.save)
        elif args.mode == "lab":
            trial(args.rounds, simulate_polling=args.scenario == "poll")
        else:
            accounts = read_grant(saved=args.saved)
            success = True
            for account in accounts:
                result = authenticate(account)
                report("login", **result)
                if not (result["imap"] and result["smtp"]) or "failed" in result:
                    success = False
            if not success:
                return 1
            if args.mode == "live":
                trial(1, accounts)
    except (KeyboardInterrupt, EOFError):
        return 130
    except (
        ValueError,
        TypeError,
        OSError,
        RuntimeError,
        SubprocessError,
        JsonRpcError,
        imaplib.IMAP4.error,
    ) as error:
        report(
            "failure",
            command=args.mode,
            error=type(error).__name__,
            step=str(error) if isinstance(error, StepFailure) else "other",
        )
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
