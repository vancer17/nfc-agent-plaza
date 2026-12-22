"""机位维护与常规预览、实时统计的本机互斥和复核。锁不影响 P0 供帧，待复核状态跨重启保留。"""

import fcntl
import json
import os
import re
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass
from pathlib import Path
from tempfile import NamedTemporaryFile

from camera_edge.config import MAX_CONFIG, private_dir, read_private, slug

from .config import Plan, integer, load_plan


@dataclass(frozen=True)
class _Revision:
    """开始移动时冻结旧修订，核准前不存指纹；核准后拒绝回退和同修订偷换规则。"""

    revision: int
    fingerprint: str | None


def _load(path: Path) -> dict[str, _Revision]:
    """无维护记录的旧部署沿用原计划；记录损坏、权限不当或有多个待复核项时拒绝放行。"""
    try:
        rows = read_private(path)
    except FileNotFoundError:
        return {}
    records: dict[str, _Revision] = {}
    for key, row in rows.items():
        if not isinstance(row, dict) or row.keys() != {"revision", "fingerprint"}:
            raise ValueError("机位复核记录无效")
        fingerprint = row["fingerprint"]
        if fingerprint is not None and (
                not isinstance(fingerprint, str) or not re.fullmatch("[a-f0-9]{64}", fingerprint)):
            raise ValueError("机位复核指纹无效")
        records[slug(key)] = _Revision(integer(row["revision"], 1, 2**31 - 1), fingerprint)
    if not records or sum(item.fingerprint is None for item in records.values()) > 1:
        raise ValueError("机位待复核记录无效")
    return records


def _save(path: Path, records: dict[str, _Revision]) -> None:
    """先确保持久化，后开放取景。停电、进程异常或手机断开不等同于人工核准。"""
    data = json.dumps({key: asdict(item) for key, item in records.items()}).encode()
    if len(data) > MAX_CONFIG:
        raise ValueError("机位复核记录已达容量上限")
    with NamedTemporaryFile(dir=path.parent, delete_on_close=False) as tmp:
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
        os.replace(tmp.name, path)
    parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(parent)
    finally:
        os.close(parent)


def review(config: Path, plan: Plan, task: str | None = None) -> tuple[dict[str, _Revision], str | None]:
    """核对计划与已批准修订，使独立只读查询同样拒绝未复核机位。

    :param config: 补充维护记录所对应的私有计划路径。
    :param plan: 调用方本轮解析并核准的计划。
    :param task: 只有现场维护可以进入对应的待复核机位。
    :returns: 已验证的修订记录及当前维护任务，供维护流程提交变更。
    """
    path = config.parent / f".maintenance.{plan.shop}.{plan.gateway}.json"
    records = _load(path)
    pending = next((key for key, item in records.items() if item.fingerprint is None), None)
    if pending is not None and pending != task:
        raise PermissionError("维护后须确认遮挡、画幅、分区和机位新修订")
    for key, old in records.items():
        current = plan.channels.get(key)
        if current and (current.revision < old.revision or (
                old.fingerprint and current.revision == old.revision and current.fingerprint != old.fingerprint)):
            raise PermissionError("机位修订已回退或同版规则已变化")
    return records, pending


def approve_locked(config: Path, plan: Plan, task: str, approval: int) -> None:
    """核准持有独占运行目录和当前计划锁的机位，保留其他通道的复核记录。

    :param config: 切换后的实际计划路径。
    :param plan: 当前重新读回并校验过的完整计划。
    :param task: 现场独占取景所标记的通道。
    :param approval: 管理员确认的新修订。
    :raises PermissionError: 计划、维护目标或待批准修订有变化。
    """
    records, pending = review(config, plan, task)
    channel = plan.channels.get(task)
    if (channel is None or pending != task or approval != channel.revision
            or approval <= records[task].revision or load_plan(config) != plan):
        raise PermissionError("须明确核准待复核通道的新修订")
    records[task] = _Revision(approval, channel.fingerprint)
    _save(config.parent / f".maintenance.{plan.shop}.{plan.gateway}.json", records)


@contextmanager
def camera_access(runtime: Path, config: Path, plan: Plan, *, task: str | None = None,
                  approval: int | None = None) -> Iterator[None]:
    """运行目录和计划双锁。P0 重启重建目录时仍互斥，换计划也不会跨过同一运行目录的锁。"""
    private_dir(runtime)
    private_dir(config.parent)
    fd = os.open(runtime, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    plan_fd = None
    try:
        mode = fcntl.LOCK_EX if task is not None else fcntl.LOCK_SH
        fcntl.flock(fd, mode | fcntl.LOCK_NB)
        plan_fd = os.open(config, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
        fcntl.flock(plan_fd, mode | fcntl.LOCK_NB)
        if load_plan(config) != plan or not os.path.samestat(os.fstat(plan_fd), config.lstat()):
            raise PermissionError("授权计划已更新")
        path = config.parent / f".maintenance.{plan.shop}.{plan.gateway}.json"
        records, _ = review(config, plan, task)
        if task is not None:
            if task not in plan.channels:
                raise PermissionError("维护通道未获授权")
            channel = plan.channels[task]
            if approval is not None:
                approve_locked(config, plan, task, approval)
            else:
                if channel.revision == 2**31 - 1:
                    raise ValueError("机位修订已达上限，无法预留复核修订")
                records[task] = _Revision(channel.revision, None)
                _save(path, records)
        yield
    finally:
        if plan_fd is not None:
            os.close(plan_fd)
        os.close(fd)
