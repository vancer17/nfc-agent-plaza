"""标定会话事件源。仅在授权文件、任务日志或当前定格所依赖的采集状态变化时复核。"""

from collections.abc import Callable, Iterator
from contextlib import ExitStack, aclosing, contextmanager
from pathlib import Path

from camera_edge import status_updates, watch_directory

from .calibration_access import Authority


@contextmanager
def watch_access(authority: Authority, wake: Callable[[], None]) -> Iterator[None]:
    """追踪授权库和门店库的主文件与 WAL，忽略读端关闭文件产生的无内容变化事件。

    :param authority: 由受限启动参数装配的授权仓储。
    :param wake: 仅通知需要重新鉴权，通知本身不授予权限。
    :yields: 目录监听生效的作用域。
    """
    paths = (authority.accounts, authority.shops)

    def signature() -> list[tuple[int, int, int]]:
        """计算库文件身份与写入时间，缺失时使用空值让下一次复核拒绝交付。

        :returns: 各库及其 WAL 的轻量写入标识。
        """
        result = []
        for db in paths:
            for name in (db, db.with_name(db.name + "-wal")):
                try:
                    stat = name.lstat()
                    # 读连接也可短暂创建空 WAL。它不含已提交事务，不能触发反复开库。
                    if name != db and not stat.st_size:
                        result.append((0, 0, 0))
                    else:
                        result.append((stat.st_ino, stat.st_size, stat.st_ctime_ns))
                except OSError:
                    result.append((0, 0, 0))
        return result

    previous = signature()

    def changed() -> None:
        """合并同一事务的关闭和替换事件。

        :returns: 已调度必要的授权复核。
        """
        nonlocal previous
        current = signature()
        if current != previous:
            previous = current
            wake()

    with ExitStack() as stack:
        for db in paths:
            stack.enter_context(watch_directory(db.parent, changed, suffixes=(db.name, db.name + "-wal")))
        yield


async def watch_epoch(runtime: Path, channel: str, wake: Callable[[], None]) -> None:
    """仅按目标机位的在线状态、来源与代次变化唤醒，帧序号和质量计数器不触发查库。

    :param runtime: 本机 P0 私有运行目录。
    :param channel: 已经鉴权的定格机位。
    :param wake: 应复核或收回定格的通知。
    """
    previous = None
    try:
        async with aclosing(status_updates(runtime)) as events:
            async for channels in events:
                current = channels.get(channel)
                if not isinstance(current, dict):
                    break
                state = (current.get("state"), current.get("source_id"), current.get("epoch"))
                if previous != state:
                    previous = state
                    wake()
    except (OSError, ValueError, TimeoutError):
        pass
    finally:
        wake()
