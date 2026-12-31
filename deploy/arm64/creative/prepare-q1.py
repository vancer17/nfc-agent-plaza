#!/usr/bin/env python3
"""从经过校验的 C1 镜像取出两个脚本，在 Q1 上只读挂载。无需运行或重建镜像。"""
from hashlib import sha256
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

runtime = Path(os.environ.get("C1_RUNTIME", "/opt/plaza-q1/c1-runtime"))
image = os.environ["PLAZA_C1_IMAGE"]
files = {
    "c1-worker/engine.mts": "385cb63a6b3604f39356aef44965cce0719cc1a8cccc7ed0e540248da9fa0942",
    "c1-storyline/computation.py": "232393bcf10018bce1c5acab9f7a342495925ebad65530663cda33dc519ddc64",
}

# 原始 --nproc 会把设备上所有同 UID 进程都算进上限。这里用本服务的 compute 子组限制 32 个任务。
# 服务端只移入启动器自身。原始模型代码仍使用一次性、无 /run、无网络、无 proc 的内层 bwrap。
def adapt(name: str, code: str) -> str:
    if name == "engine.mts":
        return code.replace(
            '  if (request && localEdit(request))',
            '  args.push("--bind", "/run/c1-procs", "/run/c1-procs");\n  if (request && localEdit(request))',
        )
    return code.replace(', "--nproc=32"', '').replace(
        '        "/usr/bin/bwrap", "--unshare-all"',
        '''        "/bin/sh", "-ec",
        'echo 0 > /run/c1-procs; grep -qx "0::/plaza-q1-c1/compute" /proc/self/cgroup; exec "$@"',
        "c1-compute", "/usr/bin/bwrap", "--unshare-all"''',
    )


runtime.mkdir(mode=0o755, parents=True, exist_ok=True)
with TemporaryDirectory(dir=runtime) as work:
    cid = subprocess.check_output(
        ["docker", "create", "--pull=never", "--network=none", "--read-only", image], text=True
    ).strip()
    try:
        for path, digest in files.items():
            target = Path(work, Path(path).name)
            subprocess.run(["docker", "cp", f"{cid}:/app/scripts/{path}", str(target)], check=True)
            if sha256(target.read_bytes()).hexdigest() != digest:
                raise RuntimeError(f"C1 文件版本不符，请检查 {path} 的隔离策略")
            adapted = adapt(target.name, target.read_text())
            if "/run/c1-procs" not in adapted or "--nproc=32" in adapted:
                raise RuntimeError(f"未能适配 {path} 的进程上限")
            target.write_text(adapted)
            target.chmod(0o644)
        for path in files:
            name = Path(path).name
            (Path(work) / name).replace(runtime / name)
    finally:
        subprocess.run(["docker", "rm", cid], check=True, stdout=subprocess.DEVNULL)
