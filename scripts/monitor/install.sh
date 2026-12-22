#!/bin/sh
# 在当前 Linux x86-64 用户目录安装固定版本媒体网关，全程不需要系统级安装权限。
set -eu
umask 077
if [ "$(uname -s)-$(uname -m)" != Linux-x86_64 ]; then
  echo '请为当前系统安装 MediaMTX v1.23.0，再设置 MONITOR_MEDIAMTX_BIN。' >&2
  exit 1
fi
version=v1.23.0
target="$HOME/.local/share/nfc-agent-plaza/mediamtx-$version"
mkdir -p "$target"
temp=$(mktemp -d "$target/.install-XXXXXXXX")
trap 'rm -rf -- "$temp"' EXIT
cd "$temp"
curl --proto '=https' --proto-redir '=https' -fsSL --retry 2 --max-time 180 \
  "https://github.com/bluenviron/mediamtx/releases/download/$version/mediamtx_${version}_linux_amd64.tar.gz" \
  -o gateway.tar.gz
echo 'cd82c51ba450f2a495a54e3a2780c63cfe06fc2686ef453171b71759f1c30bbc  gateway.tar.gz' | sha256sum -c -
tar -xzf gateway.tar.gz mediamtx LICENSE
chmod 700 mediamtx
mv LICENSE mediamtx "$target/"
echo '已安装 MediaMTX v1.23.0。'
