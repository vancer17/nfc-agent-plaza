#!/bin/bash
# Apple Silicon 可选前景模型。仅写当前用户的演示目录，完整检查后才启用。
set -euo pipefail
umask 077
fail() { echo "$*" >&2; exit 1; }
[[ "$(uname -sm)" = "Darwin arm64" ]] || fail "请在 Apple Silicon Mac 的原生终端运行。"
[[ $EUID != 0 ]] || fail "请用运行演示版的普通账号安装，无需 sudo。"
scripts=$(cd "$(dirname "$0")/.." && pwd -P)
resources=$(cd "$scripts/../.." && pwd -P)
root="${PLAZA_DEMO_HOME:-$HOME/Library/Application Support/Agent Plaza}"
runtime="$root/cutout"
export PATH="$resources/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin"
[[ "$root" = /* && -x "$resources/bin/uv" && -x "$resources/bin/ffmpeg" && -x "$resources/bin/ffprobe" ]] ||
  fail "请从已安装的 Agent Plaza.app 运行此脚本。"
[[ ! -e "$runtime" && ! -L "$runtime" ]] || fail "已存在 $runtime。如需重装，请先退出应用并移走原扩展目录。"
xcrun --find clang++ >/dev/null 2>&1 || fail "请先执行 xcode-select --install 安装命令行工具。"
command -v brew >/dev/null || fail "请先安装 Apple Silicon 版 Homebrew。"
cv=$(brew --prefix opencv@4 2>/dev/null || true)
if [[ ! -f "$cv/include/opencv4/opencv2/tracking.hpp" ]]; then cv=$(brew --prefix opencv 2>/dev/null || true); fi
ort=$(brew --prefix onnxruntime 2>/dev/null || true)
[[ -f "$cv/include/opencv4/opencv2/tracking.hpp" && -f "$ort/include/onnxruntime/onnxruntime_cxx_api.h" ]] ||
  fail "请先执行 brew install opencv@4 onnxruntime 安装原生库。"

mkdir -p "$root"
stage=$(mktemp -d "$root/.cutout.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
mkdir -p "$stage"/{bin,models,build}
cd "$stage"

# 仅读取同包 Linux 安装清单的锁定值，不执行其中的系统安装命令。
manifest="$scripts/a2-cutout/install.sh"
rev=$(sed -n 's/^rev=//p' "$manifest")
[[ "$rev" =~ ^[0-9a-f]{40}$ ]] || fail "缺少有效的 cuttingfloor 版本。"
git init -q upstream
git -C upstream fetch --depth=1 --no-tags https://github.com/Mvp2o-ai/cuttingfloor.git "$rev"
git -C upstream checkout --detach "$rev"
src=upstream/tools/vision
flags=(-O2 -std=c++17 -arch arm64 "-I$cv/include/opencv4" "-L$cv/lib" "-Wl,-rpath,$cv/lib")
xcrun clang++ "${flags[@]}" "$src/vision.cpp" -o bin/cf-vision \
  -lopencv_tracking -lopencv_video -lopencv_objdetect -lopencv_dnn -lopencv_imgproc -lopencv_core
xcrun clang++ "${flags[@]}" "$src/segment.cpp" -o bin/cf-segment \
  "-I$ort/include/onnxruntime" "-L$ort/lib" "-Wl,-rpath,$ort/lib" -lonnxruntime -lopencv_imgproc -lopencv_core

# 用固定的 Apple Silicon CPython 轮子生成三种尺寸。运行时仅需其标准库。
export UV_PYTHON_INSTALL_DIR="$stage/python" UV_PYTHON_BIN_DIR="$stage/build/bin"
export UV_CACHE_DIR="$stage/build/cache" UV_NO_CONFIG=1
uv venv --managed-python --python 3.12 build/venv
python=build/venv/bin/python
uv pip install --python "$python" --require-hashes --only-binary :all: --strict -r - <<'REQ'
onnx==1.17.0 --hash=sha256:0e906e6a83437de05f8139ea7eaf366bf287f44ae5cc44b2850a30e296421f2f
numpy==2.2.6 --hash=sha256:894b3a42502226a1cac872f840030665f33326fc3dac8e57c607905773cdcde3 --hash=sha256:de749064336d37e340f640b05f24e9e3dd678c57318c7289d222a8a2f543e90c
protobuf==5.29.6 --hash=sha256:b5a169e664b4057183a34bdc424540e86eea47560f3c123a0d64de4e137f9269
REQ
"$python" -I - <<'PY'
from pathlib import Path
import sys
exe = Path(sys.executable).resolve().relative_to(Path("python").resolve())
Path("bin/python3").symlink_to(Path("../python") / exe)
PY

download() {
  local name=$1 target=$2 digest url
  read -r digest url < <(awk -v name="$name" '$1=="download" && $2==name {d=$3; getline; print d,$1; exit}' "$manifest")
  [[ "$digest" =~ ^[0-9a-f]{64}$ && "$url" = https://huggingface.co/*/resolve/*/onnx/model.onnx ]] ||
    fail "无有效的模型清单 $name"
  curl -fsSL --retry 3 --connect-timeout 30 --proto '=https' --proto-redir '=https' "$url" -o "$target"
  echo "$digest  $target" | shasum -a 256 -c -
}
download modnet.onnx build/modnet.onnx
download birefnet-lite.onnx models/birefnet-lite.onnx
"$python" -I "$src/modnet-static.py" build/modnet.onnx models

# 一段无人物的合成视频。退出码 3 表示模型完成推理但未找到主体，属正常结果。
ffmpeg -v error -nostdin -f lavfi -i color=s=128x128:r=30 -frames:v 2 -c:v libx264 build/input.mp4
for subject in people product; do
  status=0
  bin/python3 -I "$scripts/a2-cutout/render.py" --runtime "$stage" --subject "$subject" \
    --source build/input.mp4 --output "build/$subject.mp4" --color '#ffffff' --start 0 --frames 2 \
    2>build/render.log || status=$?
  if [[ $status != 0 && $status != 3 ]]; then
    cat build/render.log >&2
    fail "前景模型自检失败 $subject"
  fi
done
rm -rf build
bin/python3 -I -c 'import os, sys; os.rename(os.getcwd(), sys.argv[1])' "$runtime"
trap - EXIT
echo "已安装前景模型。请重新启动 Agent Plaza。"
