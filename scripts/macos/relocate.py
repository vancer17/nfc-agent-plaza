"""把 FFmpeg 的 Homebrew 动态依赖、上游描述与许可复制到独立的媒体工具目录。"""
import json
import shutil
import subprocess
import sys
from pathlib import Path

root = Path(sys.argv[1])
folder = root / "bin"
brew = Path(subprocess.check_output(["brew", "--prefix"], text=True).strip())
visited: set[Path] = set()


def relocate(source: Path, target: Path) -> None:
    """按真实文件去重，改用同目录引用，签名后无需安装机拥有原来的 Homebrew 路径。"""
    if target in visited:
        return
    visited.add(target)
    if source != target:
        shutil.copy2(source, target)
    target.chmod(0o755)
    changes = []
    if target.suffix == ".dylib":
        changes += ["-id", "@loader_path/" + target.name]
    libraries = subprocess.check_output(["otool", "-L", source], text=True).splitlines()[1:]
    for item in libraries:
        name = item.strip().split(" (compatibility")[0]
        if name.startswith(("/usr/lib/", "/System/")):
            continue
        dependency = Path(name.replace("@loader_path/", str(source.parent) + "/").replace("@rpath/", str(brew / "lib") + "/"))
        if dependency.resolve() == source.resolve():
            continue
        if not dependency.is_file() or not dependency.resolve().is_relative_to(brew):
            raise ValueError(f"无法装配 {name}")
        alias = dependency.name
        changes += ["-change", name, "@loader_path/" + alias]
        relocate(dependency.resolve(), folder / alias)
    if changes:
        subprocess.run(["install_name_tool", *changes, target], check=True)
    subprocess.run(["codesign", "--force", "--sign", "-", target], check=True)


for tool in ("ffmpeg", "ffprobe"):
    relocate(folder / tool, folder / tool)
for formula in ("x264", "webp", "freetype", "harfbuzz", "fontconfig", "lame"):
    out = root / "licenses" / formula
    out.mkdir(exist_ok=True)
    data = json.loads(subprocess.check_output(["brew", "info", "--json=v2", formula]))["formulae"][0]
    (out / "source.json").write_text(json.dumps({k: data[k] for k in ("name", "homepage", "license", "urls")}, indent=2))
    for document in (brew / "opt" / formula).iterdir():
        if document.name.upper().startswith(("COPYING", "LICENSE")) and document.is_file():
            shutil.copy(document, out)
