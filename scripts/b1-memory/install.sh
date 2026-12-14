#!/usr/bin/env bash
# 为 Debian 上的 B1 安装已经验证的 ReMe 版本，仅监听本机试点门店。
set -euo pipefail
repo_path="$(cd "$(dirname "$0")/../.." && pwd)"
base_dir="$HOME/nfc-agent-plaza-integrations"
src_dir="$base_dir/b1-reme"
venv_dir="$base_dir/b1-reme-venv"
revision=6ee967a095e97cf6c95bb1f89cbfff89d9210315
mkdir -p "$base_dir"
if [[ ! -e "$src_dir" ]]; then
  git init -q "$src_dir"
  git -C "$src_dir" fetch --depth 1 https://github.com/agentscope-ai/ReMe.git "$revision"
  git -C "$src_dir" checkout -q --detach FETCH_HEAD
fi
if [[ "$(git -C "$src_dir" rev-parse HEAD)" != "$revision" ]]; then
  echo "已有 ReMe 源码版本不同，请保留本地工作并选择已验证的版本。" >&2
  exit 1
fi
python3 -m venv "$venv_dir"
"$venv_dir/bin/pip" install -e "$src_dir/reme_studio/web/python" -e "$src_dir[core]"
systemctl --user link "$repo_path/scripts/b1-memory/nfc-b1-reme.service"
systemctl --user daemon-reload
systemctl --user enable --now nfc-b1-reme.service
