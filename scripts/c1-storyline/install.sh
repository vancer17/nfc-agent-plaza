#!/usr/bin/env bash
# C1 门店 CPU 基础包。构建机取得固定版 FireRed 与预编译依赖，门店也可完全离线安装。
set -euo pipefail
umask 077
code=$(cd "$(dirname "$0")" && pwd)
home=${C1_STORYLINE_HOME:-"$HOME/.local/share/c1-storyline"}
[[ $(uname -sm) == 'Linux x86_64' ]] || { echo '目前基础包仅支持 Linux x86_64' >&2; exit 1; }

# 只有使用 OSS 中转的部署需要显式启用。离线构建与安装时均指定 C1_INSTALL_OSS=1。
oss=${C1_INSTALL_OSS:-0}
[[ "$oss" == 0 || "$oss" == 1 ]] || { echo 'C1_INSTALL_OSS 必须为 0 或 1' >&2; exit 1; }

# 在临时目录内校验固定来源后打补丁，失败时保留原有安装。
prepare_firered_source() {
  local target=$1 rev=c9e945215586f45c12a61c1951ee9a8e9c43a027
  curl -fsSL --proto '=https' --retry 3 --max-time 180 \
    "https://codeload.github.com/FireRedTeam/FireRed-OpenStoryline/tar.gz/$rev" -o "$target/source.tgz"
  echo "e78b4e4adbe53e526b29b128940682fa5183b555b076a2b7e114cbba4f83b0c6  $target/source.tgz" | sha256sum -c -
  mkdir "$target/upstream"
  tar -xzf "$target/source.tgz" --strip-components=1 -C "$target/upstream"
  patch --batch -d "$target/upstream" -p1 < "$code/agent.patch"
  rm "$target/source.tgz"
}

if [[ ${1:-} == --prepare ]]; then
  # 仅在对应架构的构建机运行。打包干净的可迁移解释器，虚拟环境在目标路径创建。
  target=${2:?请提供未占用的绝对离线包目录}
  [[ $# -le 3 && "$target" == /* && ! -e "$target" && ! -L "$target" ]]
  mkdir -p "$(dirname "$target")"
  temp=$(mktemp -d "$target.tmp.XXXXXXXX")
  trap 'rm -rf -- "$temp"' EXIT
  bash "$code/../c1-worker/prepare.sh" "$temp/worker"
  cp "$code"/{install.sh,agent.patch,requirements.txt} "$temp/worker/scripts/c1-storyline/"
  prepare_firered_source "$temp"
  UV_HTTP_TIMEOUT=300 uv python install --no-bin --install-dir "$temp/runtime" cpython@3.11.18
  mv "$temp/runtime/cpython-3.11.18-linux-x86_64-gnu" "$temp/cpython"
  rm -rf -- "$temp/runtime"
  "$temp/cpython/bin/python3.11" -IBm pip --disable-pip-version-check download \
    --require-hashes --only-binary=:all: --dest "$temp/wheels" -r "$code/requirements.txt"
  if [[ "$oss" == 1 ]]; then
    # oss2、crcmod 仅发布源码包。在构建机核对源包并编译，门店不需编译器或在线构建依赖。
    cp "$code/requirements-oss.txt" "$temp/worker/scripts/c1-storyline/"
    "$temp/cpython/bin/python3.11" -IBm pip --disable-pip-version-check wheel --no-deps \
      --require-hashes --wheel-dir "$temp/oss-wheels" -r "$code/requirements-oss.txt"
    # 编译后的 wheel 与源包摘要不同，单独锁定离线包，用于拒绝目录里额外放入的包。
    (cd "$temp/oss-wheels" && sha256sum ./*.whl |
      awk '{split(substr($2,3),pkg,"-"); print pkg[1] "==" pkg[2] " --hash=sha256:" $1}' > requirements.txt)
  fi
  if [[ $# == 3 ]]; then
    # 可选传入同版目标系统的 dpkg 状态文件，只下载缺少的系统依赖，不改动任何机器。
    test -f "$3"
    mkdir -p "$temp/debs/partial"
    apt-get -o Dir::State::status="$(realpath "$3")" -o Dir::Cache::archives="$temp/debs/" \
      -o Debug::NoLocking=1 --no-install-recommends --download-only --yes --no-upgrade --no-remove \
      install ffmpeg fonts-noto-cjk bubblewrap python3-pil python3-numpy util-linux patch
  fi
  (cd "$temp" && find . -type f ! -path './SHA256SUMS' -print0 | sort -z | xargs -0 sha256sum > SHA256SUMS)
  mv -T "$temp" "$target"
  exit 0
fi

for cmd in ffmpeg ffprobe patch bwrap; do command -v "$cmd" >/dev/null; done
test -s /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc
if [[ ${1:-} == --offline ]]; then
  # 只接受全新路径，已有门店虚拟环境和选装模型保持可回滚。
  bundle=${2:?请提供离线包目录}
  [[ $# == 2 && "$home" == /* && ! -e "$home" && ! -L "$home" ]]
  (cd "$bundle" && sha256sum --quiet -c SHA256SUMS)
  cmp "$code/agent.patch" "$bundle/worker/scripts/c1-storyline/agent.patch"
  cmp "$code/requirements.txt" "$bundle/worker/scripts/c1-storyline/requirements.txt"
  if [[ "$oss" == 1 ]]; then
    test -d "$bundle/oss-wheels" || { echo '离线包未包含 OSS SDK，请用 C1_INSTALL_OSS=1 重新打包' >&2; exit 1; }
    cmp "$code/requirements-oss.txt" "$bundle/worker/scripts/c1-storyline/requirements-oss.txt"
  fi
  mkdir -p "$(dirname "$home")"
  mkdir "$home"
  cp -a "$bundle"/{upstream,cpython} "$home/"
  python="$home/cpython/bin/python3.11"
  "$python" -IBm venv --without-pip "$home/.venv"
  # Worker 需要按解释器真实位置只读挂载标准库，不能使用多级相对链接。
  ln -sfn "$python" "$home/.venv/bin/python"
  "$python" -IBm pip --isolated --python "$home/.venv/bin/python" --disable-pip-version-check install \
    --no-index --find-links "$bundle/wheels" --require-hashes --only-binary=:all: --no-compile -r "$code/requirements.txt"
  if [[ "$oss" == 1 ]]; then
    "$python" -IBm pip --isolated --python "$home/.venv/bin/python" --disable-pip-version-check install \
      --no-index --find-links "$bundle/oss-wheels" --require-hashes --only-binary=:all: --no-compile \
      --no-deps -r "$bundle/oss-wheels/requirements.txt"
  fi
else
  [[ $# == 0 ]] || { echo '用法: install.sh [--prepare 目录 [dpkg状态文件] | --offline 目录]' >&2; exit 1; }
  mkdir -p "$home"
  if [[ ! -e "$home/upstream" ]]; then
    temp=$(mktemp -d "$home/.source.XXXXXXXX")
    trap 'rm -rf -- "$temp"' EXIT
    prepare_firered_source "$temp"
    mv -T "$temp/upstream" "$home/upstream"
  fi
  test -x "$home/.venv/bin/python" || uv venv --python 3.11 "$home/.venv"
  UV_HTTP_TIMEOUT=300 uv pip install --python "$home/.venv/bin/python" --require-hashes --only-binary=:all: -r "$code/requirements.txt"
  if [[ "$oss" == 1 ]]; then
    UV_HTTP_TIMEOUT=300 uv pip install --python "$home/.venv/bin/python" --require-hashes --no-deps -r "$code/requirements-oss.txt"
  fi
fi
if [[ "$oss" == 1 ]]; then
  "$home/.venv/bin/python" -IBc 'from oss2 import Auth, Bucket'
fi
patch --dry-run --silent --batch -d "$home/upstream" -R -p1 < "$code/agent.patch"
export C1_STORYLINE_HOME
C1_STORYLINE_HOME=$(cd "$home" && pwd)
"$home/.venv/bin/python" "$code/run.py" --check
