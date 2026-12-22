"""标定任务的只读授权仓储。按真实登录会话核对门店、机位、待批草稿和发布范围。"""

import json
import sqlite3
import time
from dataclasses import dataclass, field
from pathlib import Path

from .calibration_plan import Document
from .config import Plan
from .sharing_store import _scope, _snapshot, unique_fields


@dataclass(frozen=True, slots=True)
class Assignment:
    """一次操作的授权快照。图像与账号凭据不进入任务快照。"""

    shop: str
    channel: str
    binding: str
    user: str
    moved: bool
    can_publish: bool
    version: int
    base: str | None
    draft: str | None
    digest: str | None
    submitted: bool
    job: str | None
    finished: bool
    expires: int = field(compare=False)  # 所有授权中最早到期的 UTC 毫秒，续期不改变绑定身份。

    def can_apply(self, command: Document) -> bool:
        """草稿锁、提交确认和管理员必须指向同一任务同一版本。

        :param command: 工作台提交或本机执行时的授权定位字段。
        :returns: 当前是否仍然允许发布该草稿。
        """
        return (self.can_publish and self.submitted and not self.finished
                and self.job is not None and self.job == command.get("key")
                and self.digest is not None and self.digest == command.get("digest")
                and self.base == command.get("base") and self.version == command.get("version"))


def _member(db: sqlite3.Connection, row: sqlite3.Row) -> bool:
    """还原工作台门店与机位交集，历史成员的单路限制也必须生效。"""
    if row["role"] == "admin":
        return True
    permissions = json.loads(row["permissions"])
    if not isinstance(permissions, list) or "monitor.view" not in permissions:
        return False
    scope = db.execute(
        "SELECT c.channels FROM account_scopes s LEFT JOIN account_camera_limits c "
        "ON c.user_id=s.user_id AND c.shop=s.shop WHERE s.user_id=? AND s.shop=?",
        (row["actor"], row["shop"])).fetchone()
    if not scope:
        return False
    if scope[0] is None:
        return True
    channels = json.loads(scope[0])
    return isinstance(channels, list) and row["channel"] in channels


@dataclass(frozen=True, slots=True)
class Authority:
    """本机配置的授权库、经营库和允许读取的普通监控桥。"""

    accounts: Path
    shops: Path
    origin: str
    bridge: Path

    def read(self, task: str, session: str, plan: Plan) -> Assignment:
        """分别在取帧、交付和发布前验证，不续期、不信任调用方提供的通道和主机信息。

        :param task: 本机签发的单机位任务号。
        :param session: 正式会话公开编号，不能用于登录。
        :param plan: 本轮读取的完整单店计划。
        :returns: 有效的任务投影，无权一律拒绝。
        """
        now = int(time.time() * 1000)
        with _snapshot(self.accounts, private=True) as db:
            db.row_factory = sqlite3.Row
            row = db.execute(
                "SELECT t.*,min(t.expires,s.expires,s.absolute) AS until,u.id AS actor,u.role,u.permissions,b.binding FROM calibration_tasks t "
                "JOIN monitor_bindings b ON b.origin=t.origin AND b.shop=t.shop AND b.id=t.binding_id "
                "JOIN account_sessions s ON s.id=? JOIN account_users u ON u.id=s.user_id "
                "AND u.owner=t.owner AND u.enabled=1 JOIN account_organizations o "
                "ON o.owner=t.owner AND o.origin=t.origin WHERE t.id=? AND t.origin=? "
                "AND t.revoked=0 AND t.issued<=? AND t.expires>? AND s.expires>? AND s.absolute>? "
                "AND (t.user_id=u.id OR (t.publisher_id=u.id AND u.role='admin'))",
                (session, task, self.origin, now, now, now, now)).fetchone()
            if not row or not _member(db, row):
                raise PermissionError
            channels = _scope(row["binding"], row["shop"], plan)
            binding = json.loads(row["binding"], object_pairs_hook=unique_fields)
            if (row["channel"] not in channels or row["channel"] not in plan.channels
                    or binding["socket"] != str(self.bridge)):
                raise PermissionError
            can_publish = (row["role"] == "admin" and row["publisher_id"] == row["actor"]
                           and set(plan.channels).issubset(channels))
        with _snapshot(self.shops) as stores:
            if not stores.execute("SELECT 1 FROM shops WHERE id=? AND owner=?",
                                  (row["shop"], row["owner"])).fetchone():
                raise PermissionError
        return Assignment(row["shop"], row["channel"], row["binding_id"], row["actor"],
                          bool(row["maintenance"]), can_publish, row["version"], row["base"],
                          row["geometry"], row["digest"], bool(row["submitted"]), row["job"],
                          bool(row["finished"]), row["until"])
