"""应用工厂的单项目启动器。只收平台给定的可执行文件，隔离进程在本项目 www 下启动。"""

import ctypes as c
import errno
import os
import resource
import sys
from pathlib import Path

libc = c.CDLL(None, use_errno=True)


def check(result: int) -> int:
    """隔离策略安装失败必须终止，严禁退回未隔离的进程。"""
    if result < 0:
        raise OSError(c.get_errno(), "不能安装应用隔离策略")
    return result


def confine(binary: str) -> None:
    """限定文件树、发起连接与进程控制。使用 Linux amd64 的 Landlock 和 seccomp ABI。"""
    check(libc.prctl(38, 1, 0, 0, 0))  # PR_SET_NO_NEW_PRIVS
    version = check(libc.syscall(444, 0, 0, 1))  # LANDLOCK_CREATE_RULESET_VERSION
    if version < 3:
        raise RuntimeError("内核需要 Landlock ABI 3 或更高版本")
    handled = (1 << (16 if version >= 5 else 15)) - 1
    # 新内核同时隔离抽象套接字和向域外进程发送信号的能力。
    attrs = (c.c_uint64 * 3)(handled, 0, 3 if version >= 6 else 0)
    fd = check(libc.syscall(444, c.byref(attrs), 24 if version >= 6 else 8, 0))
    read_file, read_tree = 4, 4 | 8
    # 数据目录允许常规文件读写、截断、删除与套接字创建，不允许创建软链接及设备。
    writable = read_tree | 2 | (1 << 5) | (1 << 8) | (1 << 9) | (1 << 14)
    permissions = {
        binary: read_file | 1, "/lib64/ld-linux-x86-64.so.2": read_file | 1, "/usr/lib": read_tree, "/usr/lib64": read_tree,
        "/etc/ld.so.cache": read_file, "/etc/localtime": read_file, "/etc/ssl/certs": read_tree,
        "/dev/urandom": read_file, "/dev/null": read_file | 2, ".": read_tree, "../data": writable,
    }
    for path, access in permissions.items():
        if not Path(path).exists():
            continue
        handle = os.open(path, os.O_PATH | os.O_CLOEXEC)
        rule = (c.c_uint64 * 2)(access, handle)
        check(libc.syscall(445, fd, 1, c.byref(rule), 0))
        os.close(handle)
    check(libc.syscall(446, fd, 0))
    os.close(fd)
    sec = c.CDLL("libseccomp.so.2")
    sec.seccomp_init.restype = c.c_void_p
    context = c.c_void_p(sec.seccomp_init(0x7FFF0000))  # SCMP_ACT_ALLOW
    if not context:
        raise RuntimeError("无法分配 seccomp 上下文")
    for syscall in ("connect", "ptrace", "process_vm_writev", "process_vm_readv", "kill",
                    "pidfd_getfd", "pidfd_send_signal", "io_uring_setup"):
        code = check(sec.seccomp_syscall_resolve_name(syscall.encode("ascii")))
        check(sec.seccomp_rule_add(context, 0x50000 | errno.EPERM, code, 0))
    check(sec.seccomp_load(context))
    sec.seccomp_release(context)


if __name__ == "__main__":
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_NOFILE, (128, 128))
    resource.setrlimit(resource.RLIMIT_FSIZE, (256 << 20, 256 << 20))
    resource.setrlimit(resource.RLIMIT_AS, (1 << 30, 1 << 30))
    os.sched_setaffinity(0, sorted(os.sched_getaffinity(0))[:2])
    binary_path = sys.argv[1]
    confine(binary_path)
    os.execve(binary_path, [binary_path], {
        "LANG": "C.UTF-8", "TZ": "CST-8", "TMPDIR": "../data", "HOME": "../data",
        "TOKIO_WORKER_THREADS": "2", "RAYON_NUM_THREADS": "2", "MALLOC_ARENA_MAX": "2",
    })
