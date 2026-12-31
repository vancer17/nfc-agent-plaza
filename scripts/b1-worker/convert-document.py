"""B1 Office 原件离线转换。固定命令仅在新建的无网临时目录内处理一个原件，不接受用户路径。"""
import ctypes
import errno
import os
from pathlib import Path
import resource
import struct
import subprocess
import sys

import olefile
import seccomp


def isolate_with_bwrap() -> None:
    """旧内核使用独立挂载、用户和网络命名空间。启动失败时不接受原件。"""
    # Web 创建的 0700 临时目录是唯一业务挂载。运行库只读，临时管道和设备在命名空间内创建。
    runner = "/usr/bin/bwrap"
    # 不挂载 procfs，LibreOffice 取程序路径时只能解析这个固定链接。
    args = [runner, "--unshare-all", "--unshare-user", "--die-with-parent", "--new-session",
            "--cap-drop", "ALL", "--ro-bind", "/usr", "/usr", "--symlink", "usr/bin", "/bin",
            "--symlink", "usr/lib", "/lib", "--symlink", "usr/lib64", "/lib64", "--dev", "/dev",
            "--size", "33554432", "--tmpfs", "/tmp", "--bind", str(Path.cwd()), "/work",
            "--symlink", "/usr/lib/libreoffice/program/soffice.bin", "/proc/self/exe",
            "--ro-bind", str(Path(__file__).resolve()), "/convert.py", "--chdir", "/work"]
    for path in ("/etc/fonts", "/etc/libreoffice", "/etc/ld.so.cache", "/var/cache/fontconfig"):
        args += ["--ro-bind", path, path]
    # 只在新命名空间中调用转换入口，外部调用者不能通过附加命令参数跳过文件隔离。
    args += ["--remount-ro", "/", "--", "/usr/bin/python3", "-I", "-B", "-c",
             'import runpy; runpy.run_path("/convert.py")["run_converter"](private_root=True)', *sys.argv[1:]]
    os.execve(runner, args, {"HOME": "/work", "TMPDIR": "/work", "PATH": "/usr/bin:/bin",
                             "LANG": "C.UTF-8", "OMP_THREAD_LIMIT": "1"})


def restrict_files() -> None:
    """优先通过 Landlock 约束系统运行库和当前任务。旧内核使用独立文件系统。"""
    libc = ctypes.CDLL(None, use_errno=True)
    # Linux Landlock ABI 3 已支持截断限制。444/445/446 分别为创建规则集、添加规则和应用规则。
    if libc.syscall(444, 0, 0, 1) < 3:
        isolate_with_bwrap()
        raise RuntimeError("缺少文件系统隔离")
    rights = (1 << 15) - 1
    rules = libc.syscall(444, struct.pack("Q", rights), 8, 0)
    if rules < 0:
        raise RuntimeError("无法创建隔离规则")
    # 系统目录只读。当前目录可写但不能执行或创建设备。配置、密钥、数据库及其他任务不授权。
    for path, access in [
        ("/usr", 13), ("/etc/fonts", 12), ("/etc/libreoffice", 12), ("/etc/ld.so.cache", 4),
        ("/var/cache/fontconfig", 12), ("/dev/null", 6), ("/dev/urandom", 4), (".", rights & ~0x841),
        # LibreOffice 将唯一配置对应的 UNIX 管道创建在 /tmp 根目录，需要创建和清除权限，无读取权限。
        ("/tmp", (1 << 9) | (1 << 5)),
    ]:
        if not Path(path).exists():
            continue
        fd = os.open(path, os.O_PATH | os.O_CLOEXEC)
        if libc.syscall(445, rules, 1, struct.pack("Qi", access, fd), 0):
            raise RuntimeError("无法隔离文件")
        os.close(fd)
    if libc.prctl(38, 1, 0, 0, 0) or libc.syscall(446, rules, 0):
        raise RuntimeError("隔离未生效")
    os.close(rules)


def run_converter(*, private_root: bool = False) -> None:
    """两种文件隔离均在处理原件前收紧进程、网络和资源权限。"""
    policy = seccomp.SyscallFilter(defaction=seccomp.ALLOW)
    for name in ("connect", "ptrace", "process_vm_readv", "process_vm_writev", "io_uring_setup",
                 "unshare", "setns", "mount", "umount2", "pivot_root"):
        policy.add_rule(seccomp.ERRNO(errno.EPERM), name)
    # 允许 LibreOffice 的普通工作线程，禁止解析器再创建用户命名空间。
    policy.add_rule(seccomp.ERRNO(errno.EPERM), "clone", seccomp.Arg(0, seccomp.MASKED_EQ, 0x10000000, 0x10000000))
    policy.add_rule(seccomp.ERRNO(errno.ENOSYS), "clone3")
    # 只允许本地 UNIX 套接字，禁止连接已有服务。
    policy.add_rule(seccomp.ERRNO(errno.EPERM), "socket", seccomp.Arg(0, seccomp.NE, 1))
    policy.load()
    for limit, value in [(resource.RLIMIT_CPU, 10), (resource.RLIMIT_AS, 1024 * 1024 * 1024),
                         (resource.RLIMIT_FSIZE, 16 * 1024 * 1024), (resource.RLIMIT_NOFILE, 128)]:
        resource.setrlimit(limit, (value, value))
    convert(sys.argv[1], sys.argv[2:] == ["pdf"], private_root)


def convert(extension: str, as_pdf: bool, private_root: bool) -> None:
    """同一隔离策略处理旧版格式转换和只读 PDF 渲染。原件不更新链接、不执行宏。"""
    streams = {"xls": ("Workbook", "Book"), "doc": ("WordDocument",), "ppt": ("PowerPoint Document",)}
    if extension not in streams and not (as_pdf and extension in ("docx", "xlsx", "pptx")):
        raise ValueError("文件类型不符")
    path = Path("source." + extension)
    if extension in streams:
        with olefile.OleFileIO(path) as file:
            if file.exists("EncryptedPackage") or not any(file.exists(name) for name in streams[extension]):
                raise ValueError("文件类型不符或已加密")
    target = extension + "x"
    if as_pdf:
        # 文稿保留隐藏页以对齐原件页码。导出件只落在本次任务目录，不交付可编辑内容。
        filters = {"doc": "writer", "xls": "calc", "ppt": "impress"}
        module = filters[extension[:3]]
        target = "pdf:" + module + "_pdf_Export"
        if module == "impress":
            target += ':{"ExportHiddenSlides":{"type":"boolean","value":"true"}}'
    profile = Path.cwd() / "profile"
    (profile / "user").mkdir(parents=True)
    (profile / "user/registrymodifications.xcu").write_text(
        '<oor:items xmlns:oor="http://openoffice.org/2001/registry">'
        '<item oor:path="/org.openoffice.Office.Common/Security/Scripting">'
        '<prop oor:name="DisableMacrosExecution" oor:op="fuse"><value>true</value></prop>'
        '<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop></item>'
        '<item oor:path="/org.openoffice.Office.Calc/Content/Update">'
        '<prop oor:name="Link" oor:op="fuse"><value>2</value></prop></item></oor:items>')
    os.environ.update(SAL_MAX_CONCURRENCY="1", MALLOC_ARENA_MAX="2")
    # 默认入口通过 oosplash 检查 /proc。无 procfs 时直接执行，同样只允许初次配置完成后重启一次。
    binary = "/usr/lib/libreoffice/program/soffice.bin" if private_root else "/usr/bin/soffice"
    cmd = [binary, "-env:UserInstallation=" + profile.as_uri(), "--headless",
           "--norestore", "--nodefault", "--nofirststartwizard", "--convert-to", target,
           "--outdir", ".", str(path)]
    status = subprocess.run(cmd, timeout=10, stdout=subprocess.DEVNULL)
    if private_root and status.returncode == 81:
        status = subprocess.run(cmd, timeout=10, stdout=subprocess.DEVNULL)
    status.check_returncode()
    result = Path("source.pdf" if as_pdf else "source." + target)
    if not result.is_file() or result.is_symlink() or not 0 < result.stat().st_size <= 16 * 1024 * 1024:
        raise ValueError("未生成可读副本")


if __name__ == "__main__":
    restrict_files()
    run_converter()
