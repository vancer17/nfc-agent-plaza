#!/bin/sh
# 为当前用户创建独立的 CPU 推理环境，下载并校验官方 YOLOX-Tiny 模型。
set -eu
umask 077
target="$HOME/.local/share/nfc-agent-plaza/monitor-ai"
mkdir -p "$target"
if command -v uv >/dev/null 2>&1; then
  test -x "$target/venv/bin/python" || uv venv --python 3.13 "$target/venv"
  uv pip install --python "$target/venv/bin/python" -r scripts/monitor/requirements.txt
else
  python3.13 -m venv "$target/venv"
  "$target/venv/bin/python" -m pip install -r scripts/monitor/requirements.txt
fi
temp=$(mktemp "$target/.weights-XXXXXXXX")
trap 'rm -f -- "$temp"' EXIT
curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 --max-time 240 \
  https://github.com/Megvii-BaseDetection/YOLOX/releases/download/0.1.1rc0/yolox_tiny.onnx -o "$temp"
printf '%s  %s\n' 427cc366d34e27ff7a03e2899b5e3671425c262ea2291f88bb942bc1cc70b0f7 "$temp" | sha256sum -c -
mv "$temp" "$target/yolox_tiny.onnx"
echo '监控分析环境已安装。请重启监控网关，并运行 npm run monitor:ai。'
