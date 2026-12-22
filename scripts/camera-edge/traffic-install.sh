#!/bin/bash
# 门店摄像头分析独立安装。必须在维护窗口内执行，不启停采集端，不生成授权配置。
set -euo pipefail
umask 077
offline=""
optional=()
peak=50
cpu_quota=""
while (( $# )); do
  case "$1" in
    --offline)
      offline=$(realpath -e -- "${2:?需要离线资源目录}")
      [[ -d "$offline" ]]
      shift 2 ;;
    --appearance) optional=(--appearance); shift ;;
    --peak-p95) peak=${2:?需要整机其他业务的峰值 P95 百分比}; shift 2 ;;
    --cpu-quota) cpu_quota=${2:?需要 CPUQuota 正整数百分数}; shift 2 ;;
    *) echo "用法：bash traffic-install.sh --offline DIR [--appearance] [--peak-p95 50] [--cpu-quota 500]" >&2; exit 2 ;;
  esac
done
if [[ -z "$offline" ]]; then
  echo "请用 --offline 指定 traffic-models.sh 准备并核验的资源目录" >&2
  exit 2
fi
cd "$(dirname "$0")"
app="${HOME:?}/.local/share/nfc-camera-traffic"
units="$HOME/.config/systemd/user"
slice="$units/nfccamera.slice"
override="$units/nfc-camera-edge.service.d/30-traffic.conf"
service="$units/nfc-camera-traffic.service"
if [[ "$EUID" = 0 || ! -f "$units/nfc-camera-edge.service" ]]; then
  echo "请以已安装采集服务的普通用户执行" >&2
  exit 2
fi
for path in "$app" "$slice" "$override" "$service"; do
  if [[ -e "$path" || -L "$path" ]]; then
    echo "拒绝覆盖已有文件，请先检查旧安装：$path" >&2
    exit 2
  fi
done

# 只接受明确的停止状态。用户总线不可用、服务启动中或异常时也不能切换控制组。
require_stopped_capture() {
  if [[ "$(systemctl --user show -p ActiveState --value nfc-camera-edge.service)" != inactive ]]; then
    echo "采集服务仍在运行或无法核实状态，请在采集停止的维护窗口内安装" >&2
    exit 2
  fi
}
require_stopped_capture
quota=$(python3 -I - "$peak" "$(getconf _NPROCESSORS_ONLN)" "$cpu_quota" <<'PY'
import math
import platform
import sys
if platform.machine() != "x86_64" or not (3, 12) <= sys.version_info < (3, 14):
    sys.exit("需要 Linux x86_64 和 Python 3.12 或 3.13")
try:
    peak = float(sys.argv[1])
except ValueError:
    sys.exit("业务峰值 P95 百分比无效")
if not math.isfinite(peak) or not 0 <= peak < 70:
    sys.exit("业务占用无可用余量或参数无效")
cores = int(sys.argv[2])
remaining = math.floor((70 - peak) * cores)
limit = min(20 * cores, remaining)
requested = sys.argv[3]
if requested:
    if not requested.isascii() or not requested.isdecimal() or requested.startswith("0"):
        sys.exit("CPUQuota 必须为不带百分号的正整数")
    try:
        limit = int(requested)
    except ValueError:
        sys.exit("CPUQuota 正整数过长")
    if limit > remaining:
        sys.exit(f"CPUQuota 超过剩余预算上限 {remaining}%")
if limit < 1:
    sys.exit("可用 CPU 预算过低")
print(limit)
PY
)
mkdir -p "$HOME/.local/share" "$(dirname "$override")"
bash traffic-runtime.sh "$app" "$offline" "${optional[@]}"
published=()
# 发布失败只回滚本次成功创建的程序与单元，保留已有数据、密钥和采集单元。
rollback_install() {
  local file
  for file in "${published[@]}"; do rm -f -- "$file"; done
  rm -rf -- "$app"
  if (( ${#published[@]} )); then systemctl --user daemon-reload || true; fi
}
trap rollback_install EXIT
printf '%s\n' "$quota" > "$app/quota"
require_stopped_capture
# 使用禁止覆盖的重定向，原采集服务自身的 20-budget.conf 保持不变。
set -C
printf '# nfc-camera-traffic\n[Slice]\nCPUAccounting=true\nCPUQuota=%s%%\n' "$quota" > "$slice"
published+=("$slice")
printf '# nfc-camera-traffic\n[Service]\nSlice=nfccamera.slice\n' > "$override"
published+=("$override")
cat nfc-camera-traffic.service > "$service"
published+=("$service")
systemctl --user daemon-reload
trap - EXIT
echo "已安装客流分析。共享 CPUQuota=$quota%，未启用服务或连接摄像头"
