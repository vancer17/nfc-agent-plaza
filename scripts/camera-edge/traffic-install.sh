#!/bin/bash
# 门店摄像头分析独立安装。必须在维护窗口内执行，不启停采集端，不生成授权配置。
set -euo pipefail
umask 077
offline=""
appearance=0
peak=50
while (( $# )); do
  case "$1" in
    --offline)
      offline=$(realpath -e -- "${2:?需要离线资源目录}")
      [[ -d "$offline" ]]
      shift 2 ;;
    --appearance) appearance=1; shift ;;
    --peak-p95) peak=${2:?需要整机其他业务的峰值 P95 百分比}; shift 2 ;;
    *) echo "用法：bash traffic-install.sh [--offline DIR] [--appearance] [--peak-p95 50]" >&2; exit 2 ;;
  esac
done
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
quota=$(python3 -I - "$peak" "$(getconf _NPROCESSORS_ONLN)" <<'PY'
import math
import platform
import sys
if platform.machine() != "x86_64" or not (3, 12) <= sys.version_info < (3, 14):
    sys.exit("需要 Linux x86_64 和 Python 3.12 或 3.13")
peak = float(sys.argv[1])
if not 0 <= peak < 70:
    sys.exit("业务占用无可用余量或参数无效")
limit = math.floor(min(20, 70 - peak) * int(sys.argv[2]))
if limit < 1:
    sys.exit("可用 CPU 预算过低")
print(limit)
PY
)
mkdir -p "$HOME/.local/share" "$(dirname "$override")"
mkdir "$app"
published=()
# 发布失败只回滚本次成功创建的程序与单元，保留已有数据、密钥和采集单元。
rollback_install() {
  local file
  for file in "${published[@]}"; do rm -f -- "$file"; done
  rm -rf -- "$app"
  if (( ${#published[@]} )); then systemctl --user daemon-reload || true; fi
}
trap rollback_install EXIT
mkdir "$app"/{camera_edge,traffic,monitor,models}
install -m600 camera_edge/*.py "$app/camera_edge/"
install -m600 traffic/*.py "$app/traffic/"
install -m600 monitor/*.py "$app/monitor/"
install -m700 traffic-budget.sh "$app/"
printf '%s\n' "$quota" > "$app/quota"
python3 -I -m venv "$app/venv"
args=()
if [[ -n "$offline" ]]; then args+=(--no-index --find-links "$offline"); fi
"$app/venv/bin/python" -I -m pip install --disable-pip-version-check --no-cache-dir --require-hashes \
  --only-binary=:all: "${args[@]}" -r monitor-requirements.txt
models=(person-detection-retail-0013)
if (( appearance )); then models+=(person-reidentification-retail-0288); fi
for model in "${models[@]}"; do
  for ext in bin xml; do
    target="$app/models/$model.$ext"
    if [[ -n "$offline" ]]; then
      install -m600 "$offline/$model.$ext" "$target"
    else
      curl -fsSL --proto '=https' --proto-redir '=https' --max-time 120 --retry 2 \
        "https://storage.openvinotoolkit.org/repositories/open_model_zoo/2023.0/models_bin/1/$model/FP32/$model.$ext" \
        -o "$target"
    fi
  done
done

# 使用实际安装目录的推理器复核摘要与可加载性，避免另行维护第二套模型清单。
(
  cd "$app"
  OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 "$app/venv/bin/python" -EB - "$appearance" <<'PY'
from pathlib import Path
import sys
from traffic.inference import Detector
Detector(Path("models/person-detection-retail-0013.xml"))
if sys.argv[1] == "1":
    from traffic.features import RetailEncoder
    RetailEncoder(Path("models/person-reidentification-retail-0288.xml"))
PY
)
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
