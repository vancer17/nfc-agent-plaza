"""单镜标定的本机发布日志。持久化一份未完成任务及有界的历史版本。
日志只在独占目录保存计划、授权复核索引、阶段和停测区间，不保存帧、口令或可兑换票据。
"""

import fcntl
import json
import os
import re
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from dataclasses import asdict, dataclass, field
from hashlib import sha256
from pathlib import Path
from tempfile import NamedTemporaryFile
from typing import Literal, Self

from camera_edge import MAX_CONFIG, private_dir

from .calibration_plan import Document, encoded

type State = Literal["queued", "switching", "waiting", "active", "inactive", "failed", "cancelled"]
type Phase = Literal["accepted", "stopping", "replacing", "installed", "restarting", "checking", "done"]
_MAX_RECORD = MAX_CONFIG * 4  # 两份计划、审批依据及逐路进度的总上限。
_HISTORY = 64  # 每个计划保留的最近发布记录数量。


@contextmanager
def exclusive(path: Path, *, directory: bool = False) -> Iterator[None]:
    """取得非阻塞独占锁，避免与运动机位核准或配置更新并发。

    :param path: 安装路径或固定日志目录。
    :param directory: 路径必须为目录时启用。
    :yields: 保持文件描述符直到切换结束。
    """
    if directory:
        private_dir(path)
    fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | (os.O_DIRECTORY if directory else 0))
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not os.path.samestat(os.fstat(fd), path.lstat()):
            raise FileExistsError("锁定期间文件已变化")
        yield
    finally:
        os.close(fd)


@contextmanager
def replacing(path: Path, data: bytes) -> Iterator[None]:
    """同目录写入、同步和原子替换，新文件在读回复核与维护核准间仍持独占锁。

    :param path: 固定的私有文件路径。
    :param data: 已经校验的计划或日志。
    :yields: 目录同步完成且新文件不允许其他统计写入者先行使用。
    """
    private_dir(path.parent)
    with NamedTemporaryFile(dir=path.parent, delete_on_close=False) as tmp:
        fcntl.flock(tmp.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        tmp.write(data)
        tmp.flush()
        os.fsync(tmp.fileno())
        os.replace(tmp.name, path)
        parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
        yield


@dataclass(slots=True)
class Job:
    """每个任务的幂等键、审批依据、完整候选、运行意图与恢复点。"""

    key: str
    request: str
    channel: str
    base: str
    digest: str
    revision: int
    activation: int
    moved: bool
    context: Document
    before: Document
    after: Document
    phase: Phase = "accepted"
    state: State = "queued"
    message: str = "已预约切换，生效前将重新核实授权"
    units: list[str] = field(default_factory=list)
    stopped_at: int | None = None
    resumed_at: int | None = None
    prior: dict[str, int] = field(default_factory=dict)
    observed: dict[str, int] = field(default_factory=dict)

    def public(self) -> Document:
        """只向任务持有人投影本次切换结果，不返回其他通道和本机控制信息。

        :returns: 状态、修订、生效毫秒及面向现场人员的提示。
        """
        return {"id": self.key, "state": self.state, "revision": self.revision,
                "effectiveAt": self.activation * 1000, "message": self.message}

    @property
    def target(self) -> str:
        """计算批准的候选文件摘要，用于断电后的准确对账。

        :returns: 预测的新文件摘要。
        """
        return sha256(encoded(self.after)).hexdigest()

    @classmethod
    def load(cls, path: Path) -> Self:
        """读回有大小与完整性约束的单条内务记录。

        :param path: 当前任务或历史任务路径。
        :returns: 可据以恢复阶段的已验证日志。
        """
        with os.fdopen(os.open(path, os.O_RDONLY | os.O_NONBLOCK | os.O_NOFOLLOW), "rb") as stream:
            info = os.fstat(stream.fileno())
            if (info.st_uid != os.getuid() or info.st_mode & 0o077 or not stat.S_ISREG(info.st_mode)
                    or info.st_size > _MAX_RECORD):
                raise PermissionError("发布日志权限或容量异常")
            checksum, _, record = stream.read(_MAX_RECORD + 1).partition(b"\n")
        if checksum != sha256(record).hexdigest().encode():
            raise ValueError("发布日志损坏，需要现场核查")
        return cls(**json.loads(record))

    def save(self, path: Path) -> None:
        """先保存恢复点再执行下一项副作用。

        :param path: 发布控制器专用目录内的日志路径。
        """
        data = encoded(asdict(self))
        body = sha256(data).hexdigest().encode() + b"\n" + data
        if len(body) > _MAX_RECORD:
            raise ValueError("发布日志超过容量限制")
        with replacing(path, body):
            pass


class Journal:
    """按计划串行预约和执行，读者始终可访问最近一次原子提交的状态。"""

    def __init__(self, root: Path) -> None:
        """确保日志与用户草稿隔离。

        :param root: 只对边缘服务账号开放的状态目录。
        """
        private_dir(root, create=True)
        self.directory = root / "publications"
        private_dir(self.directory, create=True)
        self.current = self.directory / "current"

    def find(self, key: str | None = None) -> Job | None:
        """优先读取在途任务，允许并发读者跨越归档动作。

        :param key: 用户已授权的任务编号，省略表示查当前记录。
        :returns: 任务不存在时返回空。
        """
        if key is not None and (not isinstance(key, str) or not re.fullmatch("[A-Za-z0-9_-]{8,128}", key)):
            raise ValueError("发布请求编号无效")
        try:
            current = Job.load(self.current)
            if key is None or current.key == key:
                return current
            record = Job.load(self.directory / (key + ".job"))
            return record if record.key == key else None
        except FileNotFoundError:
            return None

    def history(self) -> Iterator[Job]:
        """按新到旧遍历有界记录，仅供边缘验证可回退范围。

        :yields: 当前及历史任务。
        """
        current = self.find()
        if current:
            yield current
        for path in self._archives():
            try:
                yield Job.load(path)
            except FileNotFoundError:
                continue

    def _archives(self) -> list[Path]:
        """读取受控边缘目录中的历史记录，按归档时刻排序。

        :returns: 最近归档优先的本机历史记录路径。
        """
        def modified(path: Path) -> int:
            """读取最后一次写入时间。

            :param path: 历史记录。
            :returns: 纳秒时间。
            """
            return path.lstat().st_mtime_ns
        return sorted(self.directory.glob("*.job"), key=modified, reverse=True)

    def enqueue(self, job: Job) -> None:
        """在调用方已持有发布锁时归档前一条终态任务。

        :param job: 通过预检和授权的下一任务。
        """
        previous = self.find()
        if previous:
            if previous.phase != "done":
                raise FileExistsError("该计划已有待处理的发布任务")
            previous.save(self.directory / (previous.key + ".job"))
            for path in self._archives()[_HISTORY:]:
                path.unlink(missing_ok=True)
        job.save(self.current)
