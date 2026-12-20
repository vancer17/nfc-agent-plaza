"""将已有 M2 双端审批协议接到人工确认事件。私有邀请只在本进程驻留。"""

from __future__ import annotations

import asyncio
import base64
import hmac
import secrets
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from functools import partial

from plaza_mqtt import (
    Account,
    Failure,
    Relation,
    Review,
    Signal,
    SignalSession,
    invitation_link,
    invitation_png,
    parse_invitation,
)

from .config import Message, Refused, Trust, digest, now
from .ledger import Ledger, Sharing
from .net_signal import blocking


@asynccontextmanager
async def signaling(trust: Trust) -> AsyncIterator[SignalSession]:
    """本机独占的短时订阅，所有退出路径均释放 MQTT。

    :param trust: 固定的部署身份。
    """
    cfg = trust.cfg
    account = Account.read(cfg.device / "account.json")
    if account.username != trust.pairing.peer.username:
        raise Refused("denied")
    link = SignalSession(cfg.route, account)
    try:
        await blocking(link.__enter__)
        yield link
    finally:
        await blocking(lambda: link.__exit__(None, None, None))


async def receive(session: SignalSession, deadline: int) -> Signal:
    """在邀请期或恢复窗口内分段收取一条信令，停用可快速取消。

    :param session: 已拿到订阅确认的会话。
    :param deadline: Unix 毫秒截止时间。
    """
    while now() < deadline:
        try:
            return await blocking(lambda: session.receive(0.25))
        except Failure as exc:
            if str(exc) != "timeout_signal":
                raise
    raise Refused("expired")


class Exchange:
    """一个节点同时只允许一个未消费的配对申请。"""

    def __init__(
        self, trust: Trust, db: Ledger, source: str = "", label: str = "共享入口"
    ) -> None:
        """创建本地回话编号，永不将底层主题、私钥或设备用户名给页面。

        :param trust: 身份及同一主体校验。
        :param db: 本节点授权仓储。
        :param source: A 选择的本地门线。
        :param label: A 侧预览名称。
        """
        self.trust = trust
        self.db = db
        self.source = source
        self.label = label
        self.id = secrets.token_hex(8)
        self.peer: str | None = None
        self.review: Review | None = None
        self.deadline = now() + 300000
        self.accepted = asyncio.Event()
        self.ready: asyncio.Future[Message] = asyncio.get_running_loop().create_future()
        self.problem: str | None = None
        self.row: Relation | None = None

    def view(self) -> Message:
        """仅展示双方固定的核对信息。"""
        stage = (
            "approved"
            if self.accepted.is_set()
            else "review"
            if self.review
            else "waiting"
        )
        return {
            "id": self.id,
            "direction": "out" if self.source else "in",
            "label": self.label,
            "stage": "failed" if self.problem else stage,
            "peer": self.peer,
            "code": self.review.code if self.review else None,
            "expiresAt": self.deadline,
            "until": self.review.grant.until * 1000 if self.review else None,
            "problem": self.problem,
        }

    def approve(self, code: str) -> None:
        """只有工作台完成管理员身份复核并提交匹配指纹才能继续。

        :param code: 另一端核对的分组指纹。
        """
        if (
            not self.review
            or self.problem
            or self.accepted.is_set()
            or now() >= self.deadline
            or not hmac.compare_digest(code.encode(), self.review.code.encode())
        ):
            raise Refused("denied")
        self.accepted.set()

    def _prepare(self, row: Relation) -> None:
        """提交加密关系之前持久化恢复信息，发生中断可逐一核实。

        :param row: 已核对的一对节点关系。
        """
        remote = self.trust.pairing.remote(row)
        self.trust.check(remote)
        self.db.prepare(
            row,
            digest(remote.certificate),
            remote.node[:12].upper(),
            self.source,
            self.label,
        )
        self.row = row

    async def run(self, link: str) -> None:
        """在已获准的生命周期内等待两端人工操作。

        :param link: B 接收的私有链接，A 端为空。
        """
        node = self.trust.pairing
        if self.source:
            invitation, token = node.invite(secrets.token_hex(16))
            self.deadline = invitation.deadline * 1000
        else:
            applicant, claim = node.join(parse_invitation(link))
            self.trust.check(applicant.source)
            self.deadline = applicant.deadline * 1000
            self.peer = applicant.source.node[:12].upper()
        async with (
            signaling(self.trust) as session,
            asyncio.timeout(max(0, (self.deadline - now()) / 1000)),
        ):
            if self.source:
                await blocking(lambda: session.listen(invitation.tag))
                self.ready.set_result(
                    {
                        "link": invitation_link(token),
                        "png": base64.b64encode(invitation_png(token)).decode(),
                        "expiresAt": self.deadline,
                    }
                )
                del token
                while True:
                    packet = await receive(session, self.deadline)
                    try:
                        review, preview = invitation.inspect(packet)
                        self.trust.check(review.receiver)
                        break
                    except (ValueError, Refused):
                        continue
                self.review = review
                self.peer = review.receiver.node[:12].upper()
                await blocking(
                    lambda: session.listen(invitation.tag, review.receiver.username)
                )
                await blocking(lambda: session.send(preview))
                await self.accepted.wait()
                row, receipt = invitation.approve(review, review.code)
                self._prepare(row)
                await blocking(
                    lambda: session.listen(row.tag, review.receiver.username)
                )
                await blocking(lambda: session.send(receipt))
                while True:
                    ack = await receive(session, self.deadline)
                    if ack.tag != row.tag:
                        continue
                    try:
                        result = invitation.commit(ack)
                        break
                    except ValueError:
                        continue
                self.db.finish(row.reference, active=True)
                await blocking(lambda: session.send(result))
            else:
                await blocking(lambda: session.listen(claim.tag, claim.recipient))
                await blocking(lambda: session.send(claim))
                self.ready.set_result({"ok": True})
                self.review = applicant.inspect(await receive(session, self.deadline))
                self.label = "入口 · " + self.review.grant.resource[:8].upper()
                applicant.receipt(await receive(session, self.deadline))
                await self.accepted.wait()
                row = applicant.approve(self.review.code)
                self._prepare(row)
                await blocking(lambda: session.listen(row.tag, claim.recipient))
                ack_confirm = node.pending(row.tag)
                await blocking(lambda: session.send(ack_confirm.packet))
                ack_confirm.accept(
                    await receive(session, min(self.deadline, now() + 4000))
                )
                self.db.finish(row.reference, active=True)


async def recover(trust: Trust, db: Ledger, row: Sharing) -> None:
    """B 的最终回执丢失仅查询已提交状态。A 未提交时绝不补发审批。

    :param trust: 已核实本方和签发身份。
    :param db: 授权事务所在仓储。
    :param row: 中断时已批准的待提交关系。
    """
    node = trust.pairing
    try:
        node.resume_route(row.id, source=row.direction == "out")
        if row.direction == "out":
            db.finish(row.id, active=True)
            return
    except ValueError:
        # 关系已在接收方持久激活，但业务映射尚未来得及提交。
        try:
            node.confirmed(row.id)
        except ValueError:
            db.finish(row.id, active=False)
        else:
            db.finish(row.id, active=True)
        return
    tag, user = node.resume_route(row.id, source=False)
    if now() >= row.since + 300000 or trust.remote != row.peer:
        db.finish(row.id, active=False)
        node.revoke(tag)
        return
    async with signaling(trust) as session:
        await blocking(lambda: session.listen(tag, user))
        for _ in range(4):
            challenge = node.pending(tag, retry=True)
            try:
                await blocking(partial(session.send, challenge.packet))
                deadline = now() + 2000
                while True:
                    packet = await receive(session, deadline)
                    try:
                        challenge.accept(packet)
                        break
                    except ValueError:
                        continue
            except (Refused, ValueError, Failure):
                await asyncio.sleep(0.4)
                continue
            db.finish(row.id, active=True)
            return
    raise Refused("timeout")
