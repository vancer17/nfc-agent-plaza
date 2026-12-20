"""边缘服务 Unix 监听端点。监控与互联分别持有独立路径和调用方账号。"""

import os
import socket
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from .config import private_dir

_LIMIT = 8  # 各监听端点允许排队的本机短连接数。


@contextmanager
def bind_local(path: Path, uid: int) -> Iterator[socket.socket]:
    """自用时要求独占目录，跨账号时仅允许受控组穿行。

    :param path: 进程专用的套接字路径。
    :param uid: 获准连接的账号，调用方还须逐连接核验内核凭据。
    :yields: 非阻塞监听端点，退出时只清理原套接字。
    """
    info = path.parent.lstat()
    shared = uid != os.getuid()
    if shared:
        if (uid <= 0 or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o777 != 0o710 or info.st_gid not in {*os.getgroups(), os.getgid()}):
            raise PermissionError("跨账号的套接字需独立的 0710 共享组目录和非特权调用账号")
    else:
        private_dir(path.parent)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(path))
        original = path.lstat()
        try:
            if shared:
                os.chown(path, -1, info.st_gid)
            path.chmod(0o660 if shared else 0o600)
            listener.listen(_LIMIT)
            listener.setblocking(False)
            yield listener
        finally:
            if path.is_socket() and os.path.samestat(path.lstat(), original):
                path.unlink()
