"""标定首个有效秒的进程间唤醒。空文件仅作通知，接收者始终从受信库复核版本和有效观测。"""

import logging
import os
import tempfile
from collections.abc import Callable, Iterator
from contextlib import ExitStack, contextmanager
from hashlib import sha256
from pathlib import Path

from camera_edge import watch_directory

_LOG = logging.getLogger(__name__)


def receipt_name(db: Path, channel: str) -> str:
    """为同一目录中的每个库和机位限定一个不携带业务数据的通知文件。

    :param db: 分析端提交进度的本地库路径。
    :param channel: 计划内的机位标识。
    :returns: 固定长度且不匹配配置或 SQLite 订阅后缀的隐藏文件名。
    """
    identity = sha256(os.fsencode(db.name) + b"\0" + channel.encode()).hexdigest()
    return f".{identity}.observed"


class CommitSignal:
    """每路版本的各统计项首次有效时唤醒。恢复依赖数据库，信号丢失由截止复核兜底。"""

    def __init__(self, db: Path) -> None:
        """记住事务所属库，不在初始化时创建任何文件。

        :param db: 当前写入的本地库路径。
        """
        self._db = db
        self._sent: dict[str, tuple[str, set[str]]] = {}

    def notify(self, channel: str, version: str, facts: set[str]) -> None:
        """在已批准的有效秒成功提交后调用，临时通知失败不能逆转已提交事务。

        :param channel: 已提交有效观测的机位。
        :param version: 当前批准的完整版本标识。
        :param facts: 本次事务已有有效秒的业务项及热度项，不携带轨迹。
        """
        previous, seen = self._sent.get(channel, ("", set()))
        if previous != version:
            seen = set()
        if facts <= seen:
            return
        self._sent[channel] = version, seen | facts
        try:
            marker = self._db.parent / receipt_name(self._db, channel)
            with tempfile.NamedTemporaryFile(dir=marker.parent, prefix=".signal-", delete_on_close=False) as temp:
                temp.close()
                os.replace(temp.name, marker)
        except OSError:
            _LOG.warning("有效秒已提交，首秒通知失败，将在恢复或截止时复核")


@contextmanager
def watch_receipt(db: Path, channel: str, bridge: Path | None, wake: Callable[[], None]) -> Iterator[None]:
    """在首次读取事务前注册回执和服务就绪通知，消除启动或恢复时的订阅空窗。

    :param db: 分析进度所属库，未安装时不创建目录。
    :param channel: 仅关注受批通道。
    :param bridge: 原监控桥未启用时省略。
    :param wake: 唤醒独立核验，文件本身不表示观测有效。
    :yields: 监听生效的作用域。
    """
    with ExitStack() as stack:
        if db.parent.is_dir():
            stack.enter_context(watch_directory(db.parent, wake, suffixes=(receipt_name(db, channel),)))
        if bridge and bridge.parent.is_dir():
            stack.enter_context(watch_directory(bridge.parent, wake, suffixes=(bridge.name,)))
        yield
