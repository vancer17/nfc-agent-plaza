"""M2 实验入口。双进程人工核对与合成联调分开，均不提供经营数据访问。"""

import argparse
import select
import sys
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path

from .checks import report
from .credentials import BEIJING, Account
from .invitation import read_invitation, write_invitation
from .pairing import Pairing, Review
from .signals import Signal, SignalSession
from .transport import Failure, Route


@dataclass(frozen=True)
class _Endpoint:
    """启动时固定的单端输入。"""

    device: Path
    state: Path
    issuer: Path
    status: Path
    route: Route

    def load(self) -> Pairing:
        """使用 M1 设备身份及本端私有配对目录恢复状态。"""
        return Pairing(
            self.device, self.state, self.issuer, self.status, self.route.host
        )

    def session(self, node: Pairing) -> SignalSession:
        """核对 MQTT 身份绑定，只有本机凭据可用于生产对应路由。

        :param node: 已核实的本端身份。
        """
        account = Account.read(self.device / "account.json")
        if node.peer.username != account.username:
            raise ValueError("当前 MQTT 账户与节点不匹配")
        return SignalSession(self.route, account)


def _trial(a: _Endpoint, b: _Endpoint, *, lose_result: bool) -> None:
    """仅在临时状态目录中跑一轮合成验证，固定匿名范围，双端独立算指纹。

    :param a: 测试发起方。
    :param b: 测试接收方。
    :param lose_result: 主动丢弃最终结果，重启双端后以新挑战查询。
    """
    source, receiver = a.load(), b.load()
    start = time.monotonic()
    with a.session(source) as left, b.session(receiver) as right:
        invitation, token = source.invite("m2-synthetic")
        left.listen(invitation.tag)
        png = a.state / "invite.png"
        link = a.state / "invite.link"
        write_invitation(png, token)
        write_invitation(link, token)
        scanned = read_invitation(png)
        if scanned != read_invitation(link) or scanned != token:
            raise Failure("invite_roundtrip")
        applicant, claim = receiver.join(scanned)
        if claim.recipient != source.peer.username:
            raise Failure("unexpected_source")
        right.listen(claim.tag, claim.recipient)
        right.send(claim)
        first, preview = invitation.inspect(left.receive())
        if first.receiver != receiver.peer:
            raise Failure("unexpected_applicant")
        left.listen(claim.tag, claim.sender)
        left.send(preview)
        second = applicant.inspect(right.receive())
        if first != second:
            raise Failure("fingerprint")
        report("verified_invitation", qr=True, link=True, independent_match=True)
        row, receipt = invitation.approve(first, second.code)
        left.listen(row.tag, claim.sender)
        left.send(receipt)
        applicant.receipt(right.receive())
        pending = applicant.approve(first.code)
        right.listen(pending.tag, claim.recipient)
        ack = receiver.pending(pending.tag)
        right.send(ack.packet)
        result = invitation.commit(left.receive())
        sizes = [
            len(item.ciphertext)
            for item in (claim, preview, receipt, ack.packet, result)
        ]
        if not lose_result:
            left.send(result)
            ack.accept(right.receive())
        report(
            "pair_commit",
            simulated_lost_result=lose_result,
            max_bytes=max(sizes),
            published_bytes=sum(sizes[:4] if lose_result else sizes),
        )
    if lose_result:
        source, receiver = a.load(), b.load()
        try:
            receiver.active(row.tag)
        except ValueError:
            pass
        else:
            raise Failure("premature_activation")
        with a.session(source) as left, b.session(receiver) as right:
            left.listen(row.tag, receiver.peer.username)
            right.listen(row.tag, source.peer.username)
            retry = receiver.pending(row.tag, retry=True)
            right.send(retry.packet)
            refreshed = source.answer_status(left.receive())
            left.send(refreshed)
            retry.accept(right.receive())
            report(
                "recovered",
                after_restart=True,
                published_bytes=len(refreshed.ciphertext)
                + len(retry.packet.ciphertext),
            )
    if a.load().active(row.tag) != row or b.load().active(row.tag) != pending:
        raise Failure("durability")
    source.revoke(row.tag)
    receiver.revoke(row.tag)
    report(
        "trial_complete",
        simulated_admin=True,
        elapsed_ms=round(1000 * (time.monotonic() - start)),
        grants_removed=True,
    )


def _show(review: Review) -> None:
    """仅在操作员交互终端显示范围和指纹，拒绝无人值守确认。

    :param review: 已验签的核对信息。
    """
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise Failure("interactive_terminal_required")
    until = datetime.fromtimestamp(review.grant.until, BEIJING).isoformat()
    print(
        f"来源 {review.source.node[:12]} → 接收 {review.receiver.node[:12]}，仅测试摘要 {review.grant.resource}，截止 {until}。\n"
        f"本端指纹 {review.code}。请与对端通过独立渠道核对。",
        file=sys.stderr,
    )


def _confirm(review: Review, link: SignalSession, decline: Callable[[], Signal]) -> str:
    """只接受操作员从另一端独立核实的核对码。

    :param review: 本轮确认信息。
    :param link: 当前已订阅的单次会话。
    :param decline: 操作员拒绝后生成的限定接收端通知。
    """
    print("确认时输入对端指纹并回车，取消时直接回车。", file=sys.stderr)
    if not select.select([sys.stdin], [], [], max(0, review.deadline - time.time()))[0]:
        raise Failure("approval_expired")
    try:
        code = input().strip().upper()
    except (EOFError, KeyboardInterrupt):
        code = ""
    if code != review.code:
        link.send(decline())
        raise Failure("fingerprint_mismatch" if code else "cancelled")
    return code


def _expect[T](
    link: SignalSession, verify: Callable[[Signal], T], seconds: float = 8
) -> T:
    """在固定期限和验证次数内忽略不相关及重复密文，不发错误回复。

    :param link: 已订阅的测试会话。
    :param verify: 当前状态允许的解密和核验。
    :param seconds: 本次等待预算。
    """
    deadline = time.monotonic() + seconds
    for _ in range(16):
        packet = link.receive(max(0, deadline - time.monotonic()))
        try:
            return verify(packet)
        except ValueError:
            continue
    raise Failure("signal_rejected")


def _resume(endpoint: _Endpoint, reference: str, *, source: bool) -> None:
    """显式恢复一次丢失的最终结果，无法激活来源端尚未提交的授权。

    :param endpoint: 当前节点。
    :param reference: 本地非敏感恢复编号。
    :param source: 来源方监听，接收方发送新挑战。
    """
    node = endpoint.load()
    tag, peer = node.resume_route(reference, source=source)
    with endpoint.session(node) as link:
        link.listen(tag, peer)
        if source:
            report("status_ready")
            link.send(_expect(link, node.answer_status, 60))
        else:
            pending = node.pending(tag, retry=True)
            link.send(pending.packet)
            _expect(link, pending.accept)
    report("status_complete", source=source)


def _exchange(endpoint: _Endpoint, path: Path, *, offer: bool) -> None:
    """独立运行一端，将临时邀请限制在五分钟窗口内。

    :param endpoint: 本端激活目录及已核实的 TLS 路由。
    :param path: 通过带外渠道传递的受限二维码或链接文件。
    :param offer: 是否为发出邀请的来源节点。
    """
    if not sys.stdin.isatty() or not sys.stderr.isatty():
        raise Failure("interactive_terminal_required")
    node = endpoint.load()
    with endpoint.session(node) as link:
        if offer:
            invitation, token = node.invite("m2-synthetic")
            link.listen(invitation.tag)
            write_invitation(path, token)
            report("invitation_ready")
            try:
                review, preview = _expect(link, invitation.inspect, 300)
                link.listen(invitation.tag, review.receiver.username)
                link.send(preview)
                _show(review)
                code = _confirm(review, link, lambda: invitation.decline(review))
                row, receipt = invitation.approve(review, code)
                print(f"恢复编号 {row.reference}", file=sys.stderr)
                link.listen(row.tag, review.receiver.username)
                link.send(receipt)
                result = _expect(link, invitation.commit, review.deadline - time.time())
                link.send(result)
            finally:
                invitation.cancel()
        else:
            applicant, claim = node.join(read_invitation(path))
            link.listen(claim.tag, claim.recipient)
            link.send(claim)
            review = _expect(link, applicant.inspect)
            _show(review)
            tag = _expect(link, applicant.receipt, review.deadline - time.time())
            link.listen(tag, claim.recipient)
            row = applicant.approve(_confirm(review, link, applicant.decline))
            print(f"恢复编号 {row.reference}", file=sys.stderr)
            ack = node.pending(row.tag)
            link.send(ack.packet)
            _expect(link, ack.accept)
        node.active(row.tag)
        report("paired", role="source" if offer else "receiver")


def run_pair(argv: list[str]) -> None:
    """执行双端合成验证或一个交互端，操作参数只接受路径与受限传输配置。

    :param argv: pair 子命令后的参数。
    """
    parser = argparse.ArgumentParser(prog="plaza_mqtt pair")
    commands = parser.add_subparsers(dest="action", required=True)
    for name in ("trial", "offer", "join", "answer", "recover"):
        command = commands.add_parser(name)
        for option in ("ca", "issuer", "status"):
            command.add_argument("--" + option, required=True, type=Path)
        command.add_argument(
            "--local", action="store_true", help="实验 Broker 证书主机为 localhost"
        )
        command.add_argument("--tcp-via", type=int)
        command.add_argument("--wss-via", type=int)
        if name == "trial":
            command.add_argument("source", type=Path)
            command.add_argument("receiver", type=Path)
            command.add_argument("--lose-result", action="store_true")
        else:
            command.add_argument("device", type=Path)
            if name in ("answer", "recover"):
                command.add_argument("reference")
            else:
                command.add_argument("file", type=Path)
    args = parser.parse_args(argv)
    tcp = Route(args.ca, via=args.tcp_via, local=args.local)
    wss = Route(args.ca, wss=True, via=args.wss_via, local=args.local)
    report("pair_start", action=args.action, local=args.local)
    if args.action == "trial":
        with tempfile.TemporaryDirectory(prefix="plaza-m2-") as tmp:
            a = _Endpoint(
                args.source, Path(tmp) / "source", args.issuer, args.status, tcp
            )
            b = _Endpoint(
                args.receiver, Path(tmp) / "receiver", args.issuer, args.status, wss
            )
            _trial(a, b, lose_result=args.lose_result)
    else:
        offer = args.action in ("offer", "answer")
        endpoint = _Endpoint(
            args.device,
            args.device / "pair-state",
            args.issuer,
            args.status,
            tcp if offer else wss,
        )
        if args.action in ("answer", "recover"):
            _resume(endpoint, args.reference, source=offer)
        else:
            _exchange(endpoint, args.file, offer=offer)
