"""M3–M5 受控试验入口。文件中转和短时 MQTT 共享双端身份、握手及受限的合成问答。

本工具只支持单条关系，设备、签发根、STUN 及网络出口由本机选择。只记录
各阶段耗时、密文大小、候选类型和固定的合成结果。没有常驻服务和业务数据接口。
"""

import argparse
import asyncio
import ctypes
import fcntl
import logging
import os
import re
import stat
import sys
import time
from collections.abc import Callable
from contextlib import ExitStack, suppress
from pathlib import Path

from paho.mqtt.client import WebsocketConnectionError

from plaza_rtc import ControlPeer, DirectError, DirectPeer

from .checks import report
from .control_trial import Trial, exercise
from .credentials import Account, read_file, write_file
from .identity import MAX_SDP_BYTES, Identity
from .negotiation import Negotiation
from .pairing import Pairing
from .recovery import Recovery
from .signals import Signal, SignalSession
from .transport import Failure, Route


def _prepare(args: argparse.Namespace) -> None:
    """只在新建的试验目录模拟完成双端 M2 确认，不写设备的正式配对目录。

    :param args: 两套独立、已激活的试验身份和当前清单。
    """
    root: Path = args.trial
    root.mkdir(mode=0o700)
    host = Route(Path(), local=args.local).host
    a = Pairing(args.source, root / "A", args.issuer, args.status, host)
    b = Pairing(args.receiver, root / "B", args.issuer, args.status, host)
    write_file(root / "reference", prepare_relation(a, b).encode("ascii"))
    report("direct_prepared", simulated_admin=True)


def prepare_relation(a: Pairing, b: Pairing) -> str:
    """在独立实验账本中完成双端确认，返回双方恢复时使用的引用。

    :param a: 模拟门店端。
    :param b: 模拟查询端。
    """
    invitation, token = a.invite("m2-synthetic")
    app, claim = b.join(token)
    first, preview = invitation.inspect(claim)
    second = app.inspect(preview)
    if first != second or first.receiver != b.peer:
        raise ValueError("模拟配对核对失败")
    left, receipt = invitation.approve(first, second.code)
    app.receipt(receipt)
    right = app.approve(first.code)
    confirmation = b.pending(right.tag)
    confirmation.accept(invitation.commit(confirmation.packet))
    if a.active(left.tag) != left or b.active(right.tag) != right:
        raise ValueError("模拟配对未完成")
    return left.reference


class _Link:
    """每次连接只在单个已获准的精确主题或一组手工传递的密封文件中投递。"""

    def __init__(
        self,
        node: Pairing,
        exchange: Negotiation,
        manual: Path | None,
        mqtt: SignalSession | None,
    ) -> None:
        """绑定当前一次性操作和收件方向。

        :param node: 信任根已核实的本机节点。
        :param exchange: 唯一协商轮次。
        :param manual: 可选的本轮私有文件目录。
        :param mqtt: 远程模式下的已订阅会话。
        """
        self.node = node
        self.exchange = exchange
        self.manual = manual
        self.mqtt = mqtt
        self.sent = 0
        self.received = 0
        self.largest = 0
        self.published = 0

    async def send(self, name: str, packet: Signal) -> None:
        """文件只暴露固定步骤和关联号，原始 SDP 保留在认证密文中。

        :param name: 协商步骤。
        :param packet: 当前阶段的加密发送内容。
        """
        if self.mqtt:
            await asyncio.to_thread(self.mqtt.send, packet)
        elif self.manual:
            write_file(
                self.manual / (name + ".bin"),
                bytes.fromhex(packet.request_id) + packet.ciphertext,
            )
            report("direct_file_ready", step=name)
        else:
            raise DirectError("signal")
        self.sent += len(packet.ciphertext)
        self.published += 1
        self.largest = max(self.largest, len(packet.ciphertext))

    async def _receive(self, name: str, timeout: float) -> Signal:
        """只等待当前步骤的密文，不跟随链接或未知路由。

        :param name: 当前期望的动作。
        :param timeout: 剩余单调时钟秒数。
        """
        if self.mqtt:
            return await asyncio.to_thread(self.mqtt.receive, timeout)
        if self.manual:
            deadline = time.monotonic() + timeout
            while time.monotonic() < deadline:
                try:
                    raw = read_file(
                        self.manual / (name + ".bin"),
                        private=True,
                        limit=MAX_SDP_BYTES + 16,
                    )
                except FileNotFoundError:
                    await asyncio.sleep(0.03)
                    continue
                return Signal(
                    self.exchange.peer.username,
                    self.node.peer.username,
                    self.exchange.tag,
                    raw[:16].hex(),
                    raw[16:],
                )
        raise Failure("timeout_signal")

    async def expect[T](
        self, name: str, verify: Callable[[Signal], T], seconds: float = 15
    ) -> T:
        """在同一截止时间内忽略无关的重复 MQTT 投递，拒绝无限消耗 CPU。

        :param name: 当前唯一允许的响应。
        :param verify: 对端身份、轮次和载荷检查。
        :param seconds: 阶段等待预算。
        """
        deadline = time.monotonic() + seconds
        for _ in range(16):
            packet = await self._receive(name, max(0, deadline - time.monotonic()))
            self.received += len(packet.ciphertext)
            try:
                return verify(packet)
            except ValueError:
                self.exchange.check()
                if self.manual:
                    break
                # 仅同一请求和同一挑战的重新签名问候可重发原证明。
                if name == "offer":
                    with suppress(ValueError):
                        await self.send("welcome", self.exchange.welcome(packet))
        raise DirectError("signal_rejected")

    async def meet(self, recovery: Recovery) -> None:
        """在同一订阅窗口持续监听。同一代次的新问候使用相同挑战、不同消息编号。

        :param recovery: 提供本机剩余窗口和授权检查的恢复调度器。
        """
        next_send = 0.0
        count = 0
        while (remaining := recovery.remaining()) > 0:
            self.exchange.check()
            if self.exchange.leader and time.monotonic() >= next_send:
                next_send = time.monotonic() + 2
                count += 1
                try:
                    await self.send("hello", self.exchange.hello())
                except Failure as exc:
                    if str(exc) != "signal_no_subscribers":
                        raise
                    if count == 1:
                        next_send = time.monotonic() + 0.4
            try:
                if self.exchange.leader:
                    await self.expect(
                        "welcome", self.exchange.contact, min(remaining, 0.4)
                    )
                else:
                    reply = await self.expect(
                        "hello", self.exchange.welcome, min(remaining, 0.4)
                    )
                    await self.send("welcome", reply)
                recovery.record("contact", hellos=count)
                return
            except Failure as exc:
                if str(exc) != "timeout_signal":
                    raise
        raise DirectError("window")

    async def contact(self) -> None:
        """由唯一发起方在短窗口内重试，错过订阅不能伪装成 ICE 失败。"""
        if not self.exchange.leader:
            reply = await self.expect("hello", self.exchange.welcome)
            await self.send("welcome", reply)
            return
        for _ in range(4):
            try:
                await self.send("hello", self.exchange.hello())
                await self.expect(
                    "welcome", self.exchange.contact, 15 if self.manual else 2
                )
                return
            except Failure as exc:
                if self.manual or str(exc) not in {
                    "signal_no_subscribers",
                    "timeout_signal",
                }:
                    raise
                if str(exc) == "signal_no_subscribers":
                    await asyncio.sleep(1)
        raise DirectError("contact")


def _elapsed(start: float) -> int:
    """返回单调计时的毫秒数。

    :param start: 本轮或阶段起点。
    """
    return round((time.monotonic() - start) * 1000)


class _NtpTime(ctypes.Structure):
    """Linux x86_64 的 glibc sys/timex.h 只读 ntptimeval，保留全部 ABI 字段。"""

    _fields_ = [
        ("seconds", ctypes.c_long),
        ("micros", ctypes.c_long),
        ("max_error", ctypes.c_long),
        ("estimated_error", ctypes.c_long),
        ("tai", ctypes.c_long),
        ("reserved", ctypes.c_long * 4),
    ]


def _synchronized() -> bool:
    """直接只读查询内核校时状态，隔离网络无需访问宿主机的 D-Bus 套接字。"""
    if (
        sys.platform != "linux"
        or os.uname().machine != "x86_64"
        or ctypes.sizeof(_NtpTime) != 72
    ):
        return False
    try:
        read = ctypes.CDLL(None).ntp_gettimex
        read.argtypes = [ctypes.POINTER(_NtpTime)]
        read.restype = ctypes.c_int
        state: int = read(ctypes.byref(_NtpTime()))
    except (AttributeError, OSError):
        return False
    # TIME_OK 与闰秒过渡状态有效，TIME_ERROR (5) 或系统调用失败均拒绝。
    return 0 <= state < 5


async def _barrier(root: Path, side: str) -> None:
    """仅供隔离用例在双方断开后停止临时代理及测试 Broker。

    :param root: 试验脚本创建的本轮私有目录。
    :param side: 本端试验角色。
    """
    meta = root.lstat()
    if (
        not stat.S_ISDIR(meta.st_mode)
        or meta.st_uid != os.getuid()
        or meta.st_mode & 0o077
    ):
        raise DirectError("file_permissions")
    write_file(root / f"{side}.released", b"")
    deadline = time.monotonic() + 15
    while not (root / "continue").is_file():
        if time.monotonic() >= deadline:
            raise DirectError("barrier")
        await asyncio.sleep(0.03)


async def _connect(
    args: argparse.Namespace,
    node: Pairing,
    exchange: Negotiation,
    route: Route,
    recovery: Recovery | None = None,
) -> None:
    """完成签名协商和直连确认，释放 MQTT 后执行单次问答或复用试验。

    :param args: 本端冻结的网络和设备选项。
    :param node: 已检查的本机身份。
    :param exchange: 本轮唯一握手。
    :param route: 可信部署的 TLS 或 WSS 路由。
    :param recovery: 可选的 M5 单关系恢复调度器。
    """
    if exchange.requester != (args.side == "B"):
        raise DirectError("authorization")
    start = time.monotonic()
    peer = (
        ControlPeer(
            args.stun, authorize=exchange.check, monitor_addresses=recovery is not None
        )
        if args.control or recovery
        else DirectPeer(args.stun, authorize=exchange.check)
    )
    try:
        with ExitStack() as stack:
            mqtt = None
            if args.manual is None:
                account = Account.read(args.device / "account.json")
                if account.username != node.peer.username:
                    raise DirectError("authorization")
                mqtt = stack.enter_context(
                    SignalSession(route, account, negotiation=True)
                )
                mqtt.listen(exchange.tag, exchange.peer.username)
            else:
                meta = args.manual.lstat()
                if (
                    not stat.S_ISDIR(meta.st_mode)
                    or meta.st_uid != os.getuid()
                    or meta.st_mode & 0o077
                ):
                    raise DirectError("file_permissions")
            link = _Link(node, exchange, args.manual, mqtt)
            report(
                "direct_listening",
                side=args.side,
                leader=exchange.leader,
                transport="file" if args.manual else "wss" if route.wss else "mqtts",
                setup_ms=_elapsed(start),
            )
            if recovery:
                recovery.record("listening", leader=exchange.leader)
                await link.meet(recovery)
            else:
                await link.contact()
            contact_ms = _elapsed(start)
            exchange.check()
            if exchange.leader:
                if recovery:
                    recovery.record("offer", leader=True)
                await link.send("offer", exchange.describe(await peer.offer()))
                await peer.accept(await link.expect("answer", exchange.accept))
            else:
                remote = await link.expect("offer", exchange.accept)
                await link.send("answer", exchange.describe(await peer.answer(remote)))
            negotiated = time.monotonic()
            report(
                "direct_negotiated",
                side=args.side,
                contact_ms=contact_ms,
                negotiation_ms=_elapsed(start) - contact_ms,
                sent_bytes=link.sent,
                received_bytes=link.received,
                max_bytes=link.largest,
                candidates=peer.candidates,
                sent_count=link.published,
            )
            path = await peer.ready(exchange.binding)
            handshake_ms = _elapsed(negotiated)
            if isinstance(peer, ControlPeer) and mqtt:
                await asyncio.sleep(3)
        if mqtt and not mqtt.released:
            raise DirectError("signal_release")
        exchange.check()
        report(
            "direct_ready",
            side=args.side,
            path=path,
            handshake_ms=handshake_ms,
            ready_ms=_elapsed(start),
            signal_released=True,
        )
        if isinstance(peer, ControlPeer):
            if recovery:
                await recovery.serve(peer, exchange)
                return
            if args.barrier:
                await _barrier(args.barrier, args.side)
            trial = Trial(
                args.control, args.hold, args.views, args.revoke_test, args.stun
            )
            await exercise(peer, node, exchange, trial, path)
            return
        exchange.check()
        if await peer.sample(exchange.requester) != path:
            raise DirectError("path")
        exchange.check()
        report(
            "direct_complete",
            side=args.side,
            path=path,
            sample=12,
            elapsed_ms=_elapsed(start),
        )
    finally:
        await peer.close()


def _run(args: argparse.Namespace) -> None:
    """独占该设备本轮协商，试验和人工配对的状态目录隔离。

    :param args: 命令行核准的本次运行参数。
    """
    route = Route(args.ca, wss=args.side == "B", via=args.via, local=args.local)
    if args.trial:
        root = args.trial / args.side
        reference = read_file(args.trial / "reference", private=True, limit=16).decode(
            "ascii"
        )
    else:
        root = args.device / "pair-state"
        reference = args.reference
    if not re.fullmatch("[a-f0-9]{16}", reference):
        raise DirectError("authorization")
    if not root.is_dir():
        raise DirectError("authorization")
    node = Pairing(args.device, root, args.issuer, args.status, route.host)
    exchange = Negotiation(
        node,
        reference,
        manual=args.manual is not None,
        control=bool(args.control or args.recover),
        recovery=args.recover,
    )
    fd = os.open(
        root / ("direct-" + reference + ".lock"),
        os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW,
        0o600,
    )
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise DirectError("busy") from None
        if args.recover:
            recovery = Recovery(
                args.side,
                exchange,
                limit=args.recover_limit,
                rounds=args.rounds,
                age=args.outage_age,
                probe=args.probe_dir,
                synchronized=_synchronized,
            )

            async def reconnect() -> None:
                """保留原授权和短期消息去重状态，只为新连接重建挑战与协商对象。"""
                exchange.check()
                if (
                    Identity.load(args.device, args.issuer, route.host).peer
                    != node.peer
                ):
                    raise DirectError("authorization")
                fresh = Negotiation(node, reference, control=True, recovery=True)
                if fresh.tag != exchange.tag:
                    raise DirectError("authorization")
                await _connect(args, node, fresh, route, recovery)

            asyncio.run(recovery.run(reconnect))
        else:
            asyncio.run(_connect(args, node, exchange, route))
    finally:
        os.close(fd)


def run_direct(argv: list[str]) -> int:
    """执行 M3–M5 受控实验，外部返回仅包含固定阶段名和本机统计。

    :param argv: direct 子命令后的本地选项。
    """
    parser = argparse.ArgumentParser(prog="plaza_mqtt direct")
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("prepare", "run"):
        cmd = commands.add_parser(name)
        cmd.add_argument("--issuer", type=Path, required=True)
        cmd.add_argument("--status", type=Path, required=True)
        cmd.add_argument("--local", action="store_true")
        if name == "prepare":
            cmd.add_argument("source", type=Path)
            cmd.add_argument("receiver", type=Path)
            cmd.add_argument("trial", type=Path)
        else:
            cmd.add_argument("--ca", type=Path, required=True)
            cmd.add_argument("--side", choices=("A", "B"), required=True)
            location = cmd.add_mutually_exclusive_group(required=True)
            location.add_argument("--trial", type=Path)
            location.add_argument("--reference")
            carrier = cmd.add_mutually_exclusive_group()
            carrier.add_argument("--manual", type=Path)
            carrier.add_argument("--via", type=int)
            cmd.add_argument("--stun")
            cmd.add_argument(
                "--control", type=int, choices=range(1, 101), metavar="N", default=0
            )
            cmd.add_argument(
                "--hold", type=int, choices=range(91), metavar="S", default=0
            )
            views = cmd.add_mutually_exclusive_group()
            views.add_argument(
                "--on-demand", dest="views", action="store_const", const=1, default=0
            )
            views.add_argument("--views", type=int, choices=range(1, 31), metavar="N")
            cmd.add_argument("--revoke-test", action="store_true")
            cmd.add_argument("--barrier", type=Path)
            cmd.add_argument("--recover", action="store_true")
            cmd.add_argument(
                "--recover-limit", type=int, choices=range(1, 7201), metavar="S"
            )
            cmd.add_argument("--rounds", type=int, choices=range(1, 12), metavar="N")
            cmd.add_argument("--probe-dir", type=Path)
            cmd.add_argument(
                "--outage-age", type=int, choices=range(604801), metavar="S"
            )
            cmd.add_argument("device", type=Path)
    args = parser.parse_args(argv)
    # 第三方 ICE 和事件循环异常可能包含端点或协商片段，实验只输出阶段事件。
    logging.disable(logging.CRITICAL)
    try:
        if args.action == "prepare":
            _prepare(args)
        else:
            if args.recover:
                if (
                    args.control
                    or args.manual
                    or args.probe_dir
                    and not args.rounds
                    or (args.probe_dir or args.outage_age is not None or args.rounds)
                    and not args.trial
                ):
                    raise DirectError("options")
                args.recover_limit = args.recover_limit or 165
                args.outage_age = args.outage_age or 0
                args.rounds = args.rounds or 0
            elif (
                args.recover_limit
                or args.outage_age is not None
                or args.probe_dir
                or args.rounds
            ):
                raise DirectError("options")
            if (
                args.views > args.control
                or (args.hold or args.revoke_test or args.barrier)
                and not args.control
                or (args.views or args.revoke_test or args.barrier)
                and not args.trial
                or args.barrier
                and args.manual
            ):
                raise DirectError("options")
            _run(args)
        return 0
    except DirectError as error:
        stage = error.stage
    except Failure as error:
        stage = (
            "delivery"
            if str(error).startswith("signal_") or str(error) == "timeout_signal"
            else "broker"
        )
    except (ValueError, PermissionError, FileNotFoundError):
        stage = "authorization"
    except (OSError, WebsocketConnectionError):
        stage = "file" if getattr(args, "manual", None) else "broker"
    report("direct_failed", stage=stage, side=getattr(args, "side", "prepare"))
    return 1
