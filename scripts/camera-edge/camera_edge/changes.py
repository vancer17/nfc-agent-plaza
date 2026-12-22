"""用 Linux 目录事件驱动私有配置复核，原子替换和事件溢出都重新读取最终状态。"""

import asyncio
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path

from inotify_simple import INotify, flags


@contextmanager
def watch_directory(home: Path, notify: Callable[[], None], *, suffixes: tuple[str, ...] = (".json",)) -> Iterator[None]:
    """在读取初始配置前注册，监听丢失时取消所属任务，防止继续使用旧授权。

    :param home: 存放授权和操作记录的目录。
    :param notify: 无阻塞的通知回调，由调用方合并同轮变更。
    :param suffixes: 需要复核的文件后缀，目录自身和队列溢出始终通知。
    :yields: 目录监听有效的作用域。
    """
    loop = asyncio.get_running_loop()
    owner = asyncio.current_task()
    if owner is None:
        raise RuntimeError("目录监听必须随任务回收")
    with INotify(nonblocking=True) as watcher:
        lost = flags.MOVE_SELF | flags.DELETE_SELF | flags.IGNORED | flags.UNMOUNT
        watcher.add_watch(home, flags.ATTRIB | flags.MODIFY | flags.CLOSE_WRITE | flags.MOVED_TO |
                          flags.MOVED_FROM | flags.DELETE | flags.CREATE | flags.MOVE_SELF | flags.DELETE_SELF)

        def ready() -> None:
            """仅在内核报告可读时排空事件，目录失效时停止持有本轮授权。

            :returns: 无。
            """
            try:
                events = watcher.read(timeout=0)
            except OSError:
                owner.cancel()
                return
            if any(event.mask & lost for event in events):
                owner.cancel()
            elif any(not event.name or event.name.endswith(suffixes) for event in events):
                notify()

        loop.add_reader(watcher.fileno(), ready)
        try:
            yield
        finally:
            loop.remove_reader(watcher.fileno())
