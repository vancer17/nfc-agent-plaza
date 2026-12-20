"""本节点的启停、配对和单向授权仓储。使用独立 SQLite 事务，不保存邀请原文或客流结果。"""

from __future__ import annotations

import os
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import Protocol

from plaza_mqtt import Relation
from sqlalchemy import URL, create_engine, select, update
from sqlalchemy.orm import DeclarativeBase, Mapped, Session, mapped_column, sessionmaker

from .config import Message, Refused, digest, notice, now


class Base(DeclarativeBase):
    """配对业务仓储的私有表定义。"""


class Switch(Base):
    """本地唯一服务开关，和网络是否健康独立。"""

    __tablename__ = "service"
    id: Mapped[int] = mapped_column(primary_key=True, doc="固定唯一槽")
    installation: Mapped[str] = mapped_column(doc="本地经营主体摘要")
    enabled: Mapped[bool] = mapped_column(default=False, doc="是否请求开启")
    revision: Mapped[int] = mapped_column(default=0, doc="防并发覆盖版本")
    accepted: Mapped[str | None] = mapped_column(doc="确认版本")
    digest: Mapped[str | None] = mapped_column(doc="确认正文摘要")
    accepted_at: Mapped[int | None] = mapped_column(doc="确认时间")
    accepted_by: Mapped[str | None] = mapped_column(doc="确认管理员")
    disabled_at: Mapped[int | None] = mapped_column(doc="停用时间")
    disabled_by: Mapped[str | None] = mapped_column(doc="停用管理员")
    membership: Mapped[int] = mapped_column(default=0, doc="同主体签发版本下界")
    remote: Mapped[str] = mapped_column(default="", doc="该签发版本对应的对端证明摘要")
    sequence: Mapped[int] = mapped_column(default=0, doc="本机权限变更序号")


class Sharing(Base):
    """R0 加密凭据的业务映射。已解除行保留为不可复活的撤销记录。"""

    __tablename__ = "sharing"
    id: Mapped[str] = mapped_column(primary_key=True, doc="双端公开恢复编号")
    invitation: Mapped[str] = mapped_column(unique=True, doc="一次性邀请标签的摘要")
    direction: Mapped[str] = mapped_column(doc="共享或接收")
    peer: Mapped[str] = mapped_column(doc="对端证明摘要")
    alias: Mapped[str] = mapped_column(doc="展示用节点短标识")
    resource: Mapped[str] = mapped_column(doc="双方已核对的随机匿名授权引用")
    source: Mapped[str] = mapped_column(doc="仅 A 持有的本机绑定指纹")
    label: Mapped[str] = mapped_column(doc="批准后的资源别名")
    phase: Mapped[str] = mapped_column(doc="准备、完成或撤销")
    state: Mapped[str] = mapped_column(doc="来源授权状态")
    held: Mapped[bool] = mapped_column(default=False, doc="本节点已暂停接收")
    epoch: Mapped[int] = mapped_column(doc="单向授权代次")
    since: Mapped[int] = mapped_column(doc="本次连续授权起点")
    until: Mapped[int] = mapped_column(doc="授权到期时间")
    notify: Mapped[bool] = mapped_column(default=False, doc="对端尚未复核本代授权")

    def status(self) -> str:
        """计算过期与接收端主动停用，无需定时修改数据库。"""
        if self.held:
            return "suspended"
        return (
            "expired" if self.state == "active" and self.until <= now() else self.state
        )


class Event(Base):
    """脱敏审计和一次性操作编号，禁止失败重放重新启用。"""

    __tablename__ = "events"
    key: Mapped[str] = mapped_column(primary_key=True, doc="命令幂等摘要")
    actor: Mapped[str] = mapped_column(doc="本地管理员")
    operation: Mapped[str] = mapped_column(doc="操作")
    reference: Mapped[str] = mapped_column(doc="公开关系编号")
    at: Mapped[int] = mapped_column(doc="操作时间")
    policy: Mapped[str | None] = mapped_column(doc="确认版本与正文摘要")


class Decision(Base):
    """操作回执只记录提交状态和前置版本，不保存回复原文。"""

    __tablename__ = "decisions"
    key: Mapped[str] = mapped_column(primary_key=True, doc="对应一次性操作摘要")
    expected: Mapped[int | None] = mapped_column(doc="提交前的授权代次或开关版本")
    outcome: Mapped[str] = mapped_column(doc="已接收、已提交、已拒绝或结果未确认")


class Repository(Protocol):
    """服务只通过仓储取得当前授权。"""

    def read(self, ref: str) -> Sharing:
        """按关系号读取已提交记录。

        :param ref: 公开关系号。
        """
        ...


class Ledger(Repository):
    """同步短事务由唯一的本地事件循环串行提交，任何 await 都在事务外。"""

    def __init__(self, root: Path, owner: str) -> None:
        """启用 SQLite 外部序号下界，拒绝把较旧备份覆盖成当前授权。

        :param root: 私有状态目录。
        :param owner: 本地经营主体。
        """
        self.anchor = root / "minimum"
        self.engine = create_engine(
            URL.create("sqlite", database=str(root / "service.sqlite")),
            hide_parameters=True,
        )
        self.sessions = sessionmaker(self.engine, expire_on_commit=False)
        try:
            self._initialize(owner)
        except BaseException:
            self.engine.dispose()
            raise

    def _initialize(self, owner: str) -> None:
        """只初始化独立存储，核验当前版本和本机经营归属。

        :param owner: 当前工作台主体。
        """
        Base.metadata.create_all(self.engine)
        with self.sessions.begin() as db:
            switch = db.get(Switch, 1)
            if switch is None:
                if self.anchor.exists():
                    raise Refused("stale")
                db.add(Switch(id=1, installation=digest(owner)))
                self._pin(0)
            elif (
                switch.installation != digest(owner)
                or int(self.anchor.read_text()) != switch.sequence
            ):
                raise Refused("stale")
        self.recheck_notice()

    def _pin(self, sequence: int) -> None:
        """在提交新授权之前先持久化最低序号，提交中断时下次启动拒绝旧快照。

        :param sequence: 新的单调序号。
        """
        temp = self.anchor.with_suffix(".new")
        with temp.open("w") as out:
            out.write(str(sequence))
            out.flush()
            os.fsync(out.fileno())
        temp.replace(self.anchor)
        fd = os.open(self.anchor.parent, os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def _advance(self, db: Session, key: str | None = None) -> None:
        """将撤销、授权及开关修改加入同一提交序列。

        :param db: 本次事务。
        :param key: 显式开关或授权变更的命令摘要，与结果一同提交。
        """
        if key is not None:
            db.get_one(Decision, key).outcome = "committed"
        row = db.get_one(Switch, 1)
        row.sequence += 1
        db.flush()
        self._pin(row.sequence)

    def status(self) -> Switch:
        """返回当前开关快照，禁止依赖浏览器的历史结果。"""
        with self.sessions() as db:
            return db.get_one(Switch, 1)

    def recheck_notice(self) -> bool:
        """告知不可读或与启用时不同时停用，恢复旧文件也不能自行恢复共享。"""
        row = self.status()
        if not row.enabled:
            return False
        try:
            current = notice()
        except Refused:
            current = None
        if current == (row.accepted, row.digest):
            return True
        self.switch(False, "policy", row.revision)
        return False

    def pin(self, serial: int, remote: str) -> None:
        """持久化最新同主体版本，拒绝替换同版和回退。

        :param serial: 通过签发根验签的清单时间。
        :param remote: 绑定的对端证明摘要。
        """
        with self.sessions.begin() as db:
            row = db.get_one(Switch, 1)
            if serial < row.membership or (
                serial == row.membership and remote != row.remote
            ):
                raise Refused("denied")
            if serial > row.membership:
                row.membership = serial
                row.remote = remote
                self._advance(db)

    @contextmanager
    def record(self, actor: str, command: Message) -> Iterator[str]:
        """先消费幂等编号。重试读取最新状态，不重新下发敏感原文。

        :param actor: 工作台已验证的操作者。
        :param command: 只记录白名单，禁止保存原始请求。
        """
        key = digest(str(command["key"]))
        op = str(command["op"])
        expected = command.get("epoch", command.get("revision"))
        with self.sessions.begin() as db:
            if db.get(Event, key):
                raise Refused("conflict")
            db.add(
                Event(
                    key=key,
                    actor=actor,
                    operation=op,
                    reference=str(command.get("id", ""))[:16],
                    at=now(),
                    policy=None,
                )
            )

            db.add(Decision(key=key, expected=expected, outcome="pending"))
        outcome = "interrupted"
        try:
            yield key
            outcome = "accepted"
        except (Refused, ValueError):
            outcome = "rejected"
            raise
        finally:
            # 开关和授权写入已经提交时，后续断线或调用方取消不得改写回执。
            with self.sessions.begin() as db:
                item = db.get_one(Decision, key)
                if item.outcome == "pending":
                    item.outcome = outcome

    def switch(
        self,
        enabled: bool,
        actor: str,
        revision: int,
        key: str | None = None,
        *,
        confirmed: tuple[str, str] | None = None,
    ) -> None:
        """停用原子暂停旧授权，重新启用不修改暂停标记。

        :param enabled: 目标服务状态。
        :param actor: 已核实的管理员或策略事件。
        :param revision: 开关界面读取的前置版本。
        :param key: 管理员命令摘要，自动策略停用时留空。
        :param confirmed: 本次管理员所见的告知版本和摘要，提交前再次比对。
        """
        with self.sessions.begin() as db:
            s = db.get_one(Switch, 1)
            if enabled and (s.enabled or s.revision != revision):
                raise Refused("stale")
            s.enabled = enabled
            s.revision += 1
            if enabled:
                s.accepted, s.digest = notice()
                if key is not None:
                    if confirmed != (s.accepted, s.digest):
                        raise Refused("stale")
                    db.get_one(Event, key).policy = "/".join(confirmed)
                s.accepted_at, s.accepted_by = now(), actor
            else:
                s.disabled_at, s.disabled_by = now(), actor
                db.execute(
                    update(Sharing)
                    .where(Sharing.phase == "preparing")
                    .values(phase="removed")
                )
                active = update(Sharing).where(Sharing.phase == "ready")
                db.execute(
                    active.where(
                        Sharing.direction == "out", Sharing.state != "suspended"
                    ).values(state="paused", epoch=Sharing.epoch + 1, notify=True)
                )
                db.execute(active.where(Sharing.direction == "in").values(held=True))
            self._advance(db, key)

    def rows(self, phase: str = "ready") -> list[Sharing]:
        """取得当前业务关系或待恢复事务。

        :param phase: 允许读取的提交阶段。
        """
        with self.sessions() as db:
            return list(db.scalars(select(Sharing).where(Sharing.phase == phase)))

    def prepare(
        self, relation: Relation, peer: str, alias: str, source: str, label: str
    ) -> None:
        """激活加密配对证明前持久化最小恢复信息，未提交前无业务权限。

        :param relation: 已经双方核对的承诺。
        :param peer: 对端证明摘要。
        :param alias: 对端短标识。
        :param source: 来源绑定指纹，接收时为空。
        :param label: 本地获准的资源名。
        """
        if not self.recheck_notice():
            raise Refused("disabled")
        with self.sessions.begin() as db:
            if db.scalar(select(Sharing).where(Sharing.phase != "removed")):
                raise Refused("conflict")
            db.add(
                Sharing(
                    id=relation.reference,
                    invitation=digest(relation.invitation),
                    direction="out" if source else "in",
                    peer=peer,
                    alias=alias,
                    resource=relation.grant.resource,
                    source=source,
                    label=label,
                    phase="preparing",
                    state="active",
                    epoch=1,
                    since=now(),
                    until=relation.grant.until * 1000,
                )
            )
            self._advance(db)

    def finish(self, ref: str, *, active: bool) -> None:
        """最终签名已落地后激活业务。重启恢复采取相同的保守授权起点。

        :param ref: 唯一资源关系号。
        :param active: 激活成功或关闭未完成申请。
        """
        if active and not self.recheck_notice():
            raise Refused("disabled")
        with self.sessions.begin() as db:
            row = db.get_one(Sharing, ref)
            if row.phase != "preparing":
                raise Refused("stale")
            row.phase = "ready" if active else "removed"
            row.since = now()
            self._advance(db)

    def read(self, ref: str) -> Sharing:
        """禁止查看尚未提交或已经解除的关系。

        :param ref: 当前授权关系号。
        """
        with self.sessions() as db:
            row = db.get(Sharing, ref)
            if row is None or row.phase != "ready":
                raise Refused("denied")
            return row

    def change(self, ref: str, epoch: int, op: str, key: str | None = None) -> None:
        """仅 A 可增发授权，B 可以暂停后恢复本地接收或解除。

        :param ref: 要变更的关系。
        :param epoch: 比较并交换的原始授权代次。
        :param op: 已核对的管理动作。
        :param key: 手动授权变更的命令摘要，来源失效时留空。
        """
        with self.sessions.begin() as db:
            row = db.get_one(Sharing, ref)
            if row.phase != "ready" or epoch != row.epoch:
                raise Refused("stale")
            if op == "remove":
                row.phase = "removed"
                row.epoch += 1
            elif row.direction == "in":
                if op != "resume" or not row.held:
                    raise Refused("denied")
                row.held = False
            else:
                if op == "pause" and row.status() == "active":
                    row.state = "paused"
                elif op == "invalidate":
                    row.state = "suspended"
                elif (
                    op == "resume"
                    and row.state == "paused"
                    or op == "renew"
                    and row.status() in {"active", "expired"}
                ):
                    if row.status() != "active":
                        row.since = now()
                    row.until = now() + 7 * 86400000
                    row.state = "active"
                else:
                    raise Refused("denied")
                row.epoch += 1
                row.notify = True
            self._advance(db, key)

    def sync(self, ref: str, epoch: int, state: str, until: int, label: str) -> None:
        """持久化远端已认证的授权状态，不持久化客流值或网络可用性。

        :param ref: 关系号。
        :param epoch: 来源代次。
        :param state: 来源提交状态。
        :param until: 截止时间。
        :param label: 仅有效授权下允许展示的别名。
        """
        with self.sessions.begin() as db:
            row = db.get_one(Sharing, ref)
            if (
                row.direction != "in"
                or row.phase != "ready"
                or row.held
                or epoch < row.epoch
            ):
                raise Refused("stale")
            # 同一代只允许时间推进导致的自然过期，恢复和续批必须有更高代次。
            if epoch == row.epoch and (
                until != row.until
                or row.state != state
                and (row.state, state) != ("active", "expired")
            ):
                raise Refused("stale")
            if (row.epoch, row.state, row.until, row.label) != (
                epoch,
                state,
                until,
                label,
            ):
                row.epoch, row.state, row.until, row.label = epoch, state, until, label
                self._advance(db)

    def acknowledged(self, ref: str, epoch: int) -> None:
        """仅在对端重新核对后清理当前代次的通知标志。

        :param ref: 当前关系号。
        :param epoch: 对方已经核对的版本。
        """
        with self.sessions.begin() as db:
            db.execute(
                update(Sharing)
                .where(Sharing.id == ref, Sharing.epoch == epoch, Sharing.notify)
                .values(notify=False)
            )
