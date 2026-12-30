"""B1 旧格式转换与扫描页识别。固定命令仅在新建的无网临时目录内处理一个原件，不接受用户路径。"""
import ctypes
import errno
import json
import os
from pathlib import Path
import resource
import struct
import subprocess
import sys

import olefile
import seccomp


def restrict() -> None:
    """将工具及其子进程限制到系统运行库和当前任务，系统不支持时关闭转换能力。"""
    libc = ctypes.CDLL(None, use_errno=True)
    # Linux Landlock ABI 3 已支持截断限制。444/445/446 分别为创建规则集、添加规则和应用规则。
    if libc.syscall(444, 0, 0, 1) < 3:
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
        ("/tmp", (1 << 9) | (1 << 5)) if sys.argv[1] != "pdf" else (".", 4),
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
    policy = seccomp.SyscallFilter(defaction=seccomp.ALLOW)
    for name in ("connect", "ptrace", "process_vm_readv", "process_vm_writev", "io_uring_setup"):
        policy.add_rule(seccomp.ERRNO(errno.EPERM), name)
    # 只允许本地 UNIX 套接字，禁止连接已有服务。
    policy.add_rule(seccomp.ERRNO(errno.EPERM), "socket", seccomp.Arg(0, seccomp.NE, 1))
    policy.load()
    for limit, value in [(resource.RLIMIT_CPU, 10), (resource.RLIMIT_AS, 1024 * 1024 * 1024),
                         (resource.RLIMIT_FSIZE, 16 * 1024 * 1024), (resource.RLIMIT_NOFILE, 128)]:
        resource.setrlimit(limit, (value, value))


def convert(extension: str, as_pdf: bool = False) -> None:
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
    subprocess.run(["/usr/bin/soffice", "-env:UserInstallation=" + profile.as_uri(), "--headless",
                    "--norestore", "--nodefault", "--nofirststartwizard", "--convert-to", target,
                    "--outdir", ".", str(path)], check=True, timeout=10, stdout=subprocess.DEVNULL)
    result = Path("source.pdf" if as_pdf else "source." + target)
    if not result.is_file() or result.is_symlink() or not 0 < result.stat().st_size <= 16 * 1024 * 1024:
        raise ValueError("未生成可读副本")


def recognize(numbers: list[str]) -> None:
    """只渲染无文本层的有限页，按原件页码返回非空 OCR 候选，未识别的页面继续计为缺口。"""
    output = []
    for number in numbers[:4]:
        if not 1 <= int(number) <= 100:
            raise ValueError("页码超限")
        try:
            subprocess.run(["/usr/bin/pdftoppm", "-f", number, "-l", number, "-scale-to", "1800",
                            "-singlefile", "-png", "source.pdf", "scan"], timeout=3, check=True)
            result = subprocess.run(["/usr/bin/tesseract", "scan.png", "stdout", "-l", "chi_sim+eng"],
                                    check=True, timeout=4, capture_output=True)
            text = result.stdout.decode("utf8").strip()
            if text:
                output.append({"page": int(number), "text": text[:20000]})
        except (subprocess.SubprocessError, UnicodeError):
            continue
    print(json.dumps(output, ensure_ascii=False))


if __name__ == "__main__":
    restrict()
    if sys.argv[1] == "pdf":
        recognize(sys.argv[2:])
    else:
        convert(sys.argv[1], sys.argv[2:] == ["pdf"])
