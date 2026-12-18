#!/bin/bash
# 分析服务启动前检查，采集和分析须共用已实际生效的 cgroup v2 父配额。
set -euo pipefail
group=$(systemctl --user show --value -p ControlGroup nfccamera.slice)
capture=$(systemctl --user show --value -p ControlGroup nfc-camera-edge.service)
analysis=$(awk -F: '$1 == "0" { print $3 }' /proc/self/cgroup)
if [[ "$group" != /*/nfccamera.slice || "$capture" != "$group/nfc-camera-edge.service" ||
      "$analysis" != "$group/nfc-camera-traffic.service" ]]; then
  echo "采集与分析服务尚未在同一个 nfccamera.slice 中运行" >&2
  exit 1
fi
read -r quota period < "/sys/fs/cgroup$group/cpu.max"
limit=$(cat "$HOME/.local/share/nfc-camera-traffic/quota")
if [[ ! "$quota" =~ ^[0-9]+$ || ! "$period" =~ ^[0-9]+$ || ! "$limit" =~ ^[0-9]+$ ]] ||
    (( quota <= 0 || period <= 0 || quota * 100 > period * limit )); then
  echo "共享 CPU 配额未生效，拒绝启动分析服务" >&2
  exit 1
fi
