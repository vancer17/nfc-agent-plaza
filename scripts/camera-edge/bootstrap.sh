#!/bin/bash
# 独立安装带摘要校验的服务运行时。仅使用参数指定的新目录，可从本机离线包安装。
set -euo pipefail
umask 077
cd "$(dirname "$0")"
target=${1:?需要新的虚拟环境路径}
case "$target" in
  /*) ;;
  *) echo "需要绝对路径" >&2; exit 2 ;;
esac
[[ ! -e "$target" && ! -L "$target" ]]
python3 -c 'import platform, sys; sys.exit(not (platform.machine() == "x86_64" and (3, 12) <= sys.version_info < (3, 14)))'
mkdir -- "$target"
trap 'rm -rf -- "$target"' EXIT
python3 -m venv "$target"
args=()
if [[ -n "${2:-}" ]]; then
  args+=(--no-index --find-links "$2")
  install -m 600 "$2/go2rtc" "$target/bin/go2rtc"
else
  curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 120 \
    --retry 3 --retry-all-errors --retry-max-time 240 \
    https://github.com/AlexxIT/go2rtc/releases/download/v1.10.0/go2rtc_linux_amd64 -o "$target/bin/go2rtc"
fi
"$target/bin/python" -m pip install --disable-pip-version-check --no-cache-dir --require-hashes \
  --only-binary=:all: "${args[@]}" -r requirements.txt
chmod 700 "$target/bin/go2rtc"
"$target/bin/python" -B -c 'from pathlib import Path; from camera_edge.config import check_gateway; import sys; check_gateway(Path(sys.argv[1]))' "$target/bin/go2rtc"
trap - EXIT
