"""B1 隔离计算入口。外层 bubblewrap 只挂载运行库和编号原件，先收紧进程权限再读取模型程序。"""
import base64
import io
import ctypes
import errno
import json
import os
import resource
import sys
import zipfile


def confine() -> None:
    """对单次计算设置硬上限，不允许新进程、联网、二次执行和变更挂载。"""
    for key, limit in (
        (resource.RLIMIT_AS, 640 * 1024 * 1024),
        (resource.RLIMIT_CPU, 20),
        (resource.RLIMIT_FSIZE, 16 * 1024 * 1024),
        (resource.RLIMIT_NOFILE, 64),
        (resource.RLIMIT_NPROC, 1),
        (resource.RLIMIT_CORE, 0),
    ):
        resource.setrlimit(key, (limit, limit))
    # 容器的已有过滤规则仍然有效。这里额外禁止创建子进程或新命名空间，失败时不执行程序。
    lib = ctypes.CDLL("libseccomp.so.2")
    lib.seccomp_init.restype = ctypes.c_void_p
    ctx = ctypes.c_void_p(lib.seccomp_init(0x7fff0000))  # SCMP_ACT_ALLOW
    if not ctx:
        raise RuntimeError("初始化隔离策略失败")
    for name in (
        "fork", "vfork", "clone", "clone3", "execve", "execveat", "unshare", "setns",
        "mount", "umount2", "pivot_root", "chroot", "socket", "socketpair", "connect",
        "ptrace", "process_vm_readv", "process_vm_writev", "memfd_create",
    ):
        number = lib.seccomp_syscall_resolve_name(name.encode("ascii"))
        if number < 0 or lib.seccomp_rule_add(ctx, 0x00050000 | errno.EPERM, number, 0):
            raise RuntimeError("设置隔离策略失败")
    if lib.seccomp_load(ctx):
        raise RuntimeError("启用隔离策略失败")
    lib.seccomp_release(ctx)


def inputs() -> list[str]:
    """按请求中的顺序返回编号原件，单份 Office 包先检查目录规模、压缩后声明大小和加密标志。"""
    paths = []
    for name in sorted(os.listdir("/input")):
        path = "/input/" + name
        if name.endswith((".xlsx", ".docx", ".pptx")):
            with zipfile.ZipFile(path) as archive:
                entries = archive.infolist()
                if any(entry.flag_bits & 1 for entry in entries):
                    raise ValueError(name + " 已加密，需提供未加密副本。")
                if len(entries) > 8192 or sum(entry.file_size for entry in entries) > 192 * 1024 * 1024:
                    raise ValueError(name + " 解压后超过单份分析上限，请提供精简副本。")
        paths.append(path)
    return paths


def export_rows(rows: list[list[object]]) -> None:
    """按独立帧输出纯数据，由受信工作台限额、校验和生成最终文件。"""
    print("\n\x1e" + json.dumps(rows, ensure_ascii=False, allow_nan=False, separators=(",", ":")))


view_count = 0


def view_image(image: object) -> None:
    """把本地图片或 PIL 画布转成限尺寸的原始像素，供当前模型查看。"""
    global view_count
    from PIL import Image, ImageOps
    if view_count >= 2:
        raise ValueError("一次最多查看两张图，请分次核对。")
    if isinstance(image, (str, os.PathLike)):
        with Image.open(image) as opened:
            view_image(ImageOps.exif_transpose(opened))
        return
    if not isinstance(image, Image.Image):
        raise TypeError("请传入 PIL.Image 对象或沙箱本地文件路径。")
    picture = image.copy()
    picture.thumbnail((1536, 1536), Image.Resampling.LANCZOS)
    if "A" in picture.getbands() or "transparency" in picture.info:
        rgba = picture.convert("RGBA")
        picture = Image.new("RGB", rgba.size, "white")
        picture.paste(rgba, mask=rgba.getchannel("A"))
    raw = picture.convert("RGB").tobytes()
    print(f"\n\x1d{picture.width},{picture.height}:" + base64.b64encode(raw).decode("ascii"))
    view_count += 1


def encode_pixels(width: int, height: int) -> None:
    """新沙箱不执行模型程序，仅读原始像素。重新编码不携带文件元数据，含网址前缀不超过 1 MiB。"""
    from PIL import Image
    if not 0 < width <= 1536 or not 0 < height <= 1536:
        raise ValueError("尺寸无效")
    image = Image.frombytes("RGB", (width, height), sys.stdin.buffer.read(width * height * 3))
    for quality in (90, 76, 60, 45):
        with io.BytesIO() as output:
            image.save(output, format="JPEG", quality=quality)
            if output.tell() <= 780000:
                print(base64.b64encode(output.getvalue()).decode("ascii"))
                return
        if quality == 60:
            image.thumbnail((1024, 1024))
    raise ValueError("图片超过单图限制")


confine()
if len(sys.argv) == 3:
    encode_pixels(int(sys.argv[1]), int(sys.argv[2]))
else:
    exec(compile(sys.stdin.read(), "<analysis>", "exec"), {
        "files": inputs(), "export_rows": export_rows, "view_image": view_image, "__name__": "__main__",
    })
