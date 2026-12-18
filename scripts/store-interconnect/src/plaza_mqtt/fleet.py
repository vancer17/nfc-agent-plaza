"""M6 实验装配。受控环境中逐店签发本地身份、双向核对授权，运行时每端只打开自己的设备。

云端仅接受一对既有试验身份，不改发证目录、认证账户或云端规则。
"""

import argparse
import asyncio
import io
import logging
import os
import stat
import traceback
from contextlib import redirect_stdout
from pathlib import Path

from plaza_rtc import DirectError

from .checks import report
from .credentials import Account, read_file, write_file
from .direct import prepare_relation
from .enrollment import enroll
from .fleet_link import Node
from .fleet_trial import FleetTrial
from .negotiation import Negotiation
from .pairing import Pairing
from .transport import Route


def _enroll(*parts: str | Path) -> None:
    """复用 M1 离线签发命令，失败即停止整批准备。

    :param parts: 本轮私有目录中的发证参数。
    """
    with redirect_stdout(io.StringIO()):
        if enroll([str(part) for part in parts]):
            raise ValueError("临时身份签发失败")


class _Lab:
    """只处理隔离目录和本地路径，业务对象不读取环境或命令行。"""

    def __init__(self, args: argparse.Namespace) -> None:
        """在读取任何外部身份前核对场景边界。

        :param args: 解析完成的试验参数。
        """
        self.root: Path = args.root
        meta = self.root.lstat()
        if (
            not stat.S_ISDIR(meta.st_mode)
            or meta.st_uid != os.getuid()
            or meta.st_mode & 0o077
        ):
            raise PermissionError("实验目录不安全")
        self.count: int = args.stores
        self.switch_probe: bool = args.cloud and args.aggregate_approved
        self.host = Route(Path(), local=not args.cloud).host
        self.devices = [self.root / f"device-{i}" for i in range(self.count + 1)]
        self.pin = self.root / "issuer" / "issuer.pub"
        self.status = self.root / "status.bin"
        external = [args.issuer, args.status, args.device_a, args.device_b]
        if args.cloud:
            if self.count != 1 or not all(external) or getattr(args, "pool", None):
                raise ValueError("云端仅允许一组已激活的试验身份")
            self.devices = [args.device_b, args.device_a]
            self.pin, self.status = args.issuer, args.status
        elif any(external) or (args.action == "prepare" and not args.pool):
            raise ValueError("隔离实验只接受临时账户池")
        if args.isolation:
            if self.count != 9 or args.aggregate_approved:
                raise ValueError("隔离验证必须独立执行")
        elif not args.cloud and (self.count > 8) != args.aggregate_approved:
            raise ValueError("超过八家必须先验证聚合隔离")

    def _node(self, index: int) -> Pairing:
        """加载一个独立配对账本，总部的全部关系共用第零个账本。

        :param index: 本轮匿名设备序号。
        """
        return Pairing(
            self.devices[index],
            self.root / f"book-{index}",
            self.pin,
            self.status,
            self.host,
        )

    def prepare(self, pool: Path | None) -> None:
        """执行一次离线准备，临时恢复编号不进入结果。

        :param pool: 本地临时 Broker 的一次性 CSV。
        """
        if pool:
            issuer = self.pin.parent
            _enroll("init", issuer, pool, self.host)
            for device in self.devices:
                activation = device / "activation.bin"
                _enroll("request", device, self.host)
                _enroll("issue", issuer, device / "request.json", activation)
                _enroll("activate", device, self.pin, activation)
            _enroll("status", issuer, self.status)
        hq = self._node(0)
        if self.switch_probe:
            # 同店八条独立的已配对试验关系只占订阅位，不另外登录或发起 ICE。
            shop = self._node(1)
            for slot in range(8):
                ref = prepare_relation(shop, hq)
                write_file(self.root / f"probe-{slot}", ref.encode("ascii"))
        for index in range(1, self.count + 1):
            reference = prepare_relation(self._node(index), hq)
            write_file(self.root / f"ref-{index}", reference.encode("ascii"))

    def _client(self, index: int, route: Route, aggregate: bool) -> Node:
        """每个客户端只装入属于本端且已确认的关系。

        :param index: 零为总部，其余为门店编号。
        :param route: 本机限定的传输出口。
        :param aggregate: 已确认场景允许临时聚合。
        """
        node = self._node(index)
        account = Account.read(self.devices[index] / "account.json")
        if node.peer.username != account.username or route.host != self.host:
            raise ValueError("节点凭据不匹配")
        jobs: dict[int, Negotiation] = {}
        for store in [index] if index else range(1, self.count + 1):
            ref = read_file(self.root / f"ref-{store}", private=True).decode("ascii")
            exchange = Negotiation(node, ref, control=True, recovery=True)
            if exchange.requester != (index == 0):
                raise ValueError("授权方向错误")
            jobs[store] = exchange
        standby: dict[str, str] = {}
        if not index and self.switch_probe:
            for slot in range(8):
                ref = read_file(self.root / f"probe-{slot}", private=True).decode(
                    "ascii"
                )
                extra = Negotiation(node, ref, control=True, recovery=True)
                if not extra.requester or extra.peer != jobs[1].peer:
                    raise ValueError("云端切换仅允许相同的一对测试身份")
                standby[extra.tag] = extra.peer.username
        return Node(index, route, account, jobs, aggregate=aggregate, standby=standby)

    async def run(self, args: argparse.Namespace) -> None:
        """只为当前命名空间装配对应的一侧。

        :param args: 端点角色及受信转接参数。
        """
        hq = args.side == "B"
        route = Route(args.ca, wss=hq, via=args.via, local=not args.cloud)
        clients = [
            self._client(i, route, hq and (args.isolation or args.aggregate_approved))
            for i in ([0] if hq else range(1, self.count + 1))
        ]
        await FleetTrial(self.root, clients, isolation=args.isolation).run()


def _failure(exc: Exception) -> None:
    """异常组只输出首个失败位置，不打印第三方异常原文和主题。

    :param exc: 执行边界捕获的异常。
    """
    while isinstance(exc, ExceptionGroup):
        exc = exc.exceptions[0]
    frames = traceback.extract_tb(exc.__traceback__)[-5:]
    report(
        "fleet_failed",
        reason=type(exc).__name__,
        stage=exc.stage if isinstance(exc, DirectError) else "trial",
        frames=" ".join(f"{frame.name}@{frame.lineno}" for frame in frames),
    )


def run_fleet(argv: list[str]) -> int:
    """M6 受控多关系入口，超出实验预算或任一端失败均不算验收成功。

    :param argv: 子命令参数。
    :return: 成功返回零。
    """
    parser = argparse.ArgumentParser(description="M6 多门店同时恢复实验")
    sub = parser.add_subparsers(dest="action", required=True)
    for action in ("prepare", "run"):
        cmd = sub.add_parser(action)
        cmd.add_argument("--root", type=Path, required=True)
        cmd.add_argument(
            "--stores", type=int, required=True, choices=range(1, 51), metavar="N"
        )
        cmd.add_argument("--cloud", action="store_true")
        cmd.add_argument("--aggregate-approved", action="store_true")
        cmd.add_argument("--isolation", action="store_true")
        for key in ("issuer", "status", "device-a", "device-b"):
            cmd.add_argument("--" + key, type=Path)
        if action == "prepare":
            cmd.add_argument("--pool", type=Path)
        else:
            cmd.add_argument("--side", choices=("A", "B"), required=True)
            cmd.add_argument("--ca", type=Path, required=True)
            cmd.add_argument("--via", type=int, required=True)
    args = parser.parse_args(argv)
    logging.disable(logging.CRITICAL)
    try:
        lab = _Lab(args)
        if args.action == "prepare":
            lab.prepare(args.pool)
        else:
            asyncio.run(lab.run(args))
    except (
        ExceptionGroup,
        OSError,
        ValueError,
        RuntimeError,
        LookupError,
        TypeError,
        AssertionError,
    ) as exc:
        _failure(exc)
        return 1
    return 0
