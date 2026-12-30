#!/usr/bin/env bash
# 内容工作台旧工程使用独立的 OpenChatCut 运行目录。安装时不改动已有引擎和工程。
set -euo pipefail
umask 077
target="${A2_OCC_HOME:-$HOME/openchatcut-a2}"
revision=72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca
if [[ "$target" != /* || -L "$target" || ( -e "$target" && ! -d "$target" ) ]]; then
  echo "请使用独立的绝对目录" >&2
  exit 1
fi
if [[ -d "$target" && -n "$(ls -A "$target")" ]]; then
  echo "目标目录已有内容，已保留。升级时请另选空目录。" >&2
  exit 1
fi
mkdir -p "$(dirname "$target")"
work="$(mktemp -d "$target.install.XXXXXXXX")"
trap 'rm -rf -- "$work"' EXIT
git init -q "$work"
git -C "$work" fetch --depth=1 https://github.com/0xsline/OpenChatCut.git "$revision"
git -C "$work" checkout --detach FETCH_HEAD
test "$(git -C "$work" rev-parse HEAD)" = "$revision"
ONNXRUNTIME_NODE_INSTALL=skip ELECTRON_SKIP_BINARY_DOWNLOAD=1 npm ci --prefix "$work" --no-audit --no-fund
(cd "$work" && node --import tsx -e 'if (require("./package.json").version !== "0.2.17") process.exit(1)')
# 同一文件系统上的目录重命名只能替换空目录，已在运行的容器须在下一次发布时重新挂载。
mv -T "$work" "$target"
