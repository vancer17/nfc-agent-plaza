#!/bin/bash
# 以当前 Linux 用户安装专用运行目录与两个用户单元，保留已有配置，按需手动启用。
set -euo pipefail
umask 077
cd "$(dirname "$0")"
app="$HOME/.local/share/nfc-camera-edge"
cfg="$HOME/.config/nfc-camera-edge"
units="$HOME/.config/systemd/user"
if [[ -e "$app" || -L "$app" ]]; then
  echo "安装目录已存在，请先卸载旧程序（保留私有配置）" >&2
  exit 2
fi
mkdir -p "$HOME/.local/share" "$units"
mkdir -m700 "$app"
# 失败时仅清理本轮创建的程序目录。
trap 'rm -rf -- "$app"' ERR
bash bootstrap.sh "$app/venv" "${1:-}"
mkdir "$app/camera_edge"
install -m600 camera_edge/*.py "$app/camera_edge/"
install -m600 requirements.txt *.md example.json "$app/"
if [[ ! -e "$cfg" ]]; then
  mkdir -m700 "$cfg"
  install -m600 example.json "$cfg/edge.json"
fi
"$app/venv/bin/python" -B -m camera_edge check
install -m600 nfc-camera-edge.service nfc-camera-authorize.service "$units/"
limit="$units/nfc-camera-edge.service.d"
mkdir -p "$limit"
if [[ ! -e "$limit/20-budget.conf" ]]; then
  # 初始视觉上限为整机的 20%，可通过 assess 实测后进一步调低。
  printf '[Service]\nCPUQuota=%s%%\n' "$((20 * $(getconf _NPROCESSORS_ONLN)))" > "$limit/20-budget.conf"
fi
systemctl --user daemon-reload
trap - ERR
echo "已安装至 $app，未自动启用、登录或连接设备"
