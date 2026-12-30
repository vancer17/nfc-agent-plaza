#!/usr/bin/env bash
# C1 内容工作台的独立 CPU 运行环境。安装时取得固定版 FireRed 源码和镜头识别权重，
# 不安装上游整套示例素材、在线搜索或账号管理服务。需要 Linux x86_64、uv、ffmpeg、fonts-noto-cjk。
set -euo pipefail
umask 077
code=$(cd "$(dirname "$0")" && pwd)
home=${C1_STORYLINE_HOME:-"$HOME/.local/share/c1-storyline"}
rev=c9e945215586f45c12a61c1951ee9a8e9c43a027
for cmd in ffmpeg ffprobe patch uv curl; do command -v "$cmd" >/dev/null; done
test -s /usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc
mkdir -p "$home"
cd "$home"
export C1_STORYLINE_HOME="$PWD"
if [[ ! -e upstream ]]; then
  curl -fsSL --retry 3 --max-time 180 "https://codeload.github.com/FireRedTeam/FireRed-OpenStoryline/tar.gz/$rev" -o source.tgz
  echo 'e78b4e4adbe53e526b29b128940682fa5183b555b076a2b7e114cbba4f83b0c6  source.tgz' | sha256sum -c -
  mkdir -p unpack
  tar -xzf source.tgz --strip-components=1 -C unpack
  patch -d unpack -p1 < "$code/agent.patch"
  mv unpack upstream
fi
# 确认已有环境的接口与本次发布匹配，避免混用另一个版本的代码。
patch --dry-run --silent --batch -d upstream -R -p1 < "$code/agent.patch"
test -x .venv/bin/python || uv venv --python 3.11 .venv
UV_HTTP_TIMEOUT=300 uv pip install --python .venv/bin/python -r "$code/requirements.txt"
.venv/bin/python "$code/run.py" --check
