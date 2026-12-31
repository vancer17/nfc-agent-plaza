"""仅供 Q1 的 B1 执行容器使用，先隔离系统目录，再启动执行进程或受信 bwrap。"""
import ctypes
import os
from pathlib import Path
import signal
import sys

libc = ctypes.CDLL(None, use_errno=True)
CLONE_NEWUSER = 0x10000000
CLONE_NEWNS, CLONE_NEWPID, CLONE_NEWUTS, CLONE_NEWIPC = 0x20000, 0x20000000, 0x4000000, 0x8000000
MS_PRIVATE, MS_REC = 1 << 18, 1 << 14
MS_RDONLY, MS_NOSUID, MS_NODEV, MS_NOEXEC = 1, 2, 4, 8
PR_SET_PDEATHSIG, PR_GET_NO_NEW_PRIVS = 1, 39


def check(result: int) -> None:
    """挂载、用户映射或降权失败时禁止继续运行。"""
    if result != 0:
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


def isolate() -> None:
    """只映射原有的非特权身份。挂载不会反向传播到外面的命名空间。"""
    uid, gid = os.getuid(), os.getgid()
    if not uid or not gid or libc.prctl(PR_GET_NO_NEW_PRIVS, 0, 0, 0, 0) != 1:
        raise RuntimeError("需要非特权用户和 no-new-privileges")
    check(libc.unshare(CLONE_NEWUSER))
    Path("/proc/self/setgroups").write_text("deny\n")
    Path("/proc/self/uid_map").write_text(f"{uid} {uid} 1\n")
    Path("/proc/self/gid_map").write_text(f"{gid} {gid} 1\n")
    check(libc.unshare(CLONE_NEWNS | CLONE_NEWPID | CLONE_NEWUTS | CLONE_NEWIPC))
    check(libc.mount(None, b"/", None, MS_PRIVATE | MS_REC, None))


def supervise() -> None:
    """新 PID 空间在 fork 后生效。向子进程转发停止信号，并防止强杀后遗留任务。"""
    reader, writer = os.pipe()
    child = os.fork()
    if child:
        os.close(reader)

        def forward(number, _frame):
            try:
                os.kill(child, number)
            except ProcessLookupError:
                pass

        for number in (signal.SIGTERM, signal.SIGINT, signal.SIGHUP):
            signal.signal(number, forward)
        status = os.waitstatus_to_exitcode(os.waitpid(child, 0)[1])
        sys.exit(status if status >= 0 else 128 - status)
    os.close(writer)
    check(libc.prctl(PR_SET_PDEATHSIG, signal.SIGKILL, 0, 0, 0))
    # 设置死亡信号前父进程可能已退出。此时写端已关闭，读端立即得到 EOF。
    os.set_blocking(reader, False)
    try:
        os.read(reader, 1)
    except BlockingIOError:
        pass
    else:
        sys.exit(1)
    os.close(reader)


def protect_proc(args: list[str]) -> list[str]:
    """恢复 Docker 通常在 proc 上的遮蔽，sys 下只给嵌套 bwrap 提供溢出身份编号。"""
    if "--proc" not in args:
        return args  # 非计算回合只创建 /proc/self/exe 链接。
    pos = args.index("--proc") + 2
    if args[pos - 1] != "/proc":
        raise ValueError("无效的 proc 挂载点")
    masks = ["--tmpfs", "/proc/sys"]
    for name in ("overflowuid", "overflowgid"):
        path = "/proc/sys/kernel/" + name
        masks += ["--ro-bind", path, path]
    masks += ["--remount-ro", "/proc/sys"]
    for name in ("acpi", "asound", "bus", "fs", "irq", "scsi"):
        path = "/proc/" + name
        if os.path.isdir(path):
            masks += ["--tmpfs", path, "--remount-ro", path]
    for name in ("kcore", "keys", "latency_stats", "sched_debug", "sysrq-trigger", "timer_list"):
        path = "/proc/" + name
        if os.path.exists(path):
            masks += ["--ro-bind", "/dev/null", path]
    return args[:pos] + masks + args[pos:]


def launch(worker: bool) -> None:
    """Worker 仅能看到本 PID 空间。仅在 bwrap 准备独立文件系统时提供其所需的内核映射。"""
    # 只在子进程覆盖 proc。监督进程保留容器原来的挂载视图，供 runc 进入并检查心跳。
    check(libc.unshare(CLONE_NEWNS))
    flags = MS_NOSUID | MS_NODEV | MS_NOEXEC
    check(libc.mount(b"proc", b"/proc", b"proc", flags, b"subset=pid" if worker else None))
    check(libc.mount(b"tmpfs", b"/sys", b"tmpfs", flags | MS_RDONLY, b"size=4096"))
    # 清空 effective/permitted/inheritable 三组能力的全部 64 位。
    check(libc.capset((ctypes.c_uint32 * 2)(0x20080522, 0), (ctypes.c_uint32 * 6)()))
    if worker:
        if any(not key.isdecimal() and key not in ("self", "thread-self") for key in os.listdir("/proc")):
            raise RuntimeError("内核未隔离 procfs")
        os.environ["B1_PRIVATE_PROC"] = "1"
        os.execv("/usr/bin/tini", ["tini", "--", "/usr/local/bin/node", "scripts/b1-worker/run.mts", *sys.argv[2:]])
    # bwrap 读取 overflowuid 和 overflowgid 后立即新建自己的 PID、挂载和网络命名空间。
    os.execv("/usr/bin/bwrap", ["bwrap", *protect_proc(sys.argv[2:])])


if __name__ == "__main__":
    if sys.argv[1:] not in (["worker"], ["worker", "--probe"]) and sys.argv[1:3] != ["bwrap", "--unshare-all"]:
        raise ValueError("无效的隔离入口")
    isolate()
    supervise()
    launch(sys.argv[1] == "worker")
