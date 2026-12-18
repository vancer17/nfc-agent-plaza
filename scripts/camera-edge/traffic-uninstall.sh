#!/bin/bash
# 仅回滚客流分析。采集仍在运行时保留父组，原配置、凭据、SQLite 和补传队列始终保留。
set -euo pipefail
app="${HOME:?}/.local/share/nfc-camera-traffic"
units="$HOME/.config/systemd/user"
slice="$units/nfccamera.slice"
override="$units/nfc-camera-edge.service.d/30-traffic.conf"
service="$units/nfc-camera-traffic.service"
[[ "$EUID" != 0 && ! -L "$app" ]]
if [[ -e "$service" || -e "$app" ]]; then
  [[ -f "$app/traffic-budget.sh" && -f "$service" && ! -L "$service" ]]
  systemctl --user stop nfc-camera-traffic.service
  systemctl --user disable nfc-camera-traffic.service
  rm -f -- "$service"
  rm -rf -- "$app"
fi
if [[ -e "$slice" || -e "$override" ]]; then
  [[ ! -L "$slice" && ! -L "$override" ]]
  grep -qx '# nfc-camera-traffic' "$slice"
  grep -qx '# nfc-camera-traffic' "$override"
  state=$(systemctl --user show -p ActiveState --value nfc-camera-edge.service)
  if [[ "$state" == inactive ]]; then
    rm -f -- "$slice" "$override"
  else
    echo "采集服务未停止，保留共享配额。在下次维护窗口停止采集后重跑本脚本可移除父组"
  fi
fi
systemctl --user daemon-reload
