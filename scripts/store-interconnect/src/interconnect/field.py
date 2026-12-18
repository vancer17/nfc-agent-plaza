"""两台受信主机的独立直连基线，手工经已认证的保密信道交换标准 SDP。

每端使用自己的空私有目录。收件方将对端文件完整写入临时名后再原子改名。
本端回收自身生成的文件，操作员负责清除对端副本。本工具不建立邮箱授权。
"""

import asyncio
import fcntl
import os
import stat
import time
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Literal

from .peer import Peer
from .status import report

_LIMIT = 65536


@contextmanager
def _workspace(directory: Path) -> Iterator[int]:
    """锁定本次私有交换目录，以同一目录描述符完成后续读写。

    :param directory: 本端操作员提前创建的空目录。
    :yield: 已核实且独占的目录描述符。
    """
    if directory.absolute() != directory.resolve(strict=True):
        raise PermissionError("交换目录不得包含符号链接或路径回退")
    fd = os.open(directory, os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY)
    try:
        info = os.fstat(fd)
        if info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise PermissionError("请使用当前用户的私有目录")
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if os.listdir(fd):
            raise FileExistsError("请为每轮协商准备新空目录")
        yield fd
    finally:
        os.close(fd)


@contextmanager
def _publish(directory: int, role: str, sdp: str) -> Iterator[None]:
    """独占写入本端描述，退出时只解除本轮文件的目录项。

    :param directory: 当前轮的目录描述符。
    :param role: 已验证的本端角色。
    :param sdp: 经本端候选策略过滤的原始描述。
    :yield: 可由操作员传递的文件存续期。
    """
    name = f"{role}.sdp"
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW
    with os.fdopen(os.open(name, flags, 0o600, dir_fd=directory), "wb") as output:
        try:
            output.write(sdp.encode("ascii"))
            output.flush()
            report("field_publish", role=role)
            yield
        finally:
            with suppress(FileNotFoundError):
                entry = os.stat(name, dir_fd=directory, follow_symlinks=False)
                if os.path.samestat(entry, os.fstat(output.fileno())):
                    os.unlink(name, dir_fd=directory)


async def _receive(directory: int, name: str) -> str:
    """限时等候一份私有的对端文件，拒绝链接、特殊文件与并发写入。

    :param directory: 当前轮的目录描述符。
    :param name: 约定的对端文件名。
    :return: 保留原始换行的 SDP，协议约束由 Peer 统一验证。
    """
    async with asyncio.timeout(120):
        while True:
            try:
                fd = os.open(
                    name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory
                )
                break
            except FileNotFoundError:
                await asyncio.sleep(0.1)
    try:
        info = os.fstat(fd)
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
            or info.st_nlink != 1
            or not 0 < info.st_size <= _LIMIT
        ):
            raise PermissionError("请检查对端文件类型、大小及访问权限")
        raw = os.read(fd, _LIMIT + 1)
        if (
            len(raw) != info.st_size
            or info.st_ctime_ns != os.fstat(fd).st_ctime_ns
            or not raw.isascii()
        ):
            raise ValueError("对端描述发生变化或编码错误")
        return raw.decode("ascii")
    finally:
        os.close(fd)


async def exchange(
    role: Literal["offer", "answer"], directory: Path, stun: str | None
) -> None:
    """在本轮手工确认的信道上交换 SDP，检查实际直连路径和一次合成查询。

    :param role: 生成提议或接听的本端角色。
    :param directory: 该角色单独使用的空私有目录。
    :param stun: 操作员指定的单个 STUN 服务，可留空。
    """
    if role not in {"offer", "answer"}:
        raise ValueError("未知协商角色")
    with _workspace(directory) as root:
        peer = Peer(stun=stun)
        try:
            report("field_ready", role=role)
            if role == "offer":
                local = await peer.offer()
            else:
                local = await peer.answer(await _receive(root, "offer.sdp"))
            with _publish(root, role, local):
                if role == "offer":
                    await peer.accept(await _receive(root, "answer.sdp"))
                start = time.monotonic()
                path = await peer.check()
                elapsed = round((time.monotonic() - start) * 1000)
        finally:
            await peer.close()
    report("field_query", role=role, ice=path, elapsed_ms=elapsed, value=12)
