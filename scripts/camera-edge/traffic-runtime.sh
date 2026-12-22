#!/bin/bash
# 在全新独立目录组装本机服务和回放工具，离线校验，不发布单元或接入设备。
set -euo pipefail
umask 077
if [[ $# -lt 2 || $# -gt 3 || $1 != /* || ( $# == 3 && $3 != --appearance ) || $EUID == 0 ]]; then
  echo '用法：以普通用户执行 bash traffic-runtime.sh 新建绝对路径 离线资源目录 [--appearance]' >&2
  exit 2
fi
app=$1
offline=$(realpath -e -- "$2")
cd "$(dirname -- "$0")"
mkdir -- "$app"
trap 'rm -rf -- "$app"' EXIT
# 先验证私有副本再解包，制品目录后续变化不得影响已核验的软件。
install -m600 "$offline/traffic-cpu.tar" "$app/runtime.tar"
printf '%s  %s\n' c5bde4835c20f2efc3b884d3bb80a5707683c3c3ed428447d0e1ac74c6c68b07 \
  "$app/runtime.tar" | sha256sum -c -
tar -C "$app" --no-same-owner -xf "$app/runtime.tar"
rm -- "$app/runtime.tar"
mkdir "$app"/{camera_edge,traffic,monitor,models}
for package in camera_edge traffic monitor; do
  install -m600 "$package"/*.py "$app/$package/"
done
install -m700 traffic-budget.sh traffic-python.sh "$app/"
models=(yolox_s)
if (( $# == 3 )); then models+=(person-reidentification-retail-0288); fi
for model in "${models[@]}"; do
  for ext in xml bin; do
    source="$offline/$model.$ext"
    [[ -f "$source" && ! -L "$source" ]]
    install -m600 "$source" "$app/models/"
  done
done

# 原有监控、标定与桌面预览保留主机解释器。原生插件只进入专用的 CPython 3.12。
python3 -I -m venv "$app/venv"
cpu="$app/cpu"
"$cpu/bin/python3.12" -I -m venv --without-pip "$cpu/venv"
install_wheels() {
  local envdir=$1 requirements=$2
  "$app/venv/bin/python" -I -m pip --isolated --python "$envdir/bin/python" install \
    --disable-pip-version-check --no-cache-dir --no-compile --require-hashes --only-binary=:all: \
    --no-index --find-links "$offline" -r "$requirements"
}
install_wheels "$app/venv" monitor-requirements.txt
install_wheels "$cpu/venv" traffic-requirements.txt
# 路径相对于此虚拟环境的 site-packages，子进程也能直接使用同一套 GI 绑定。
printf '%s\n' '../../../../python' > "$cpu/venv/lib/python3.12/site-packages/dlstreamer.pth"
if ! (
  cd "$app"
  ./traffic-python.sh -EB - "${3:-}" <<'PY'
from pathlib import Path
import sys
from traffic import ByteTracker, Detector

size = (1280, 720)
with Detector(Path("models/yolox_s.xml"), sizes=[size]) as detector:
    detector.detect(bytes(size[0] * size[1] * 3), size=size)
    if sys.argv[1] == "--appearance":
        from traffic import RetailEncoder
        RetailEncoder(Path("models/person-reidentification-retail-0288.xml"))
PY
) 2> "$app/runtime-check.log"; then
  cat "$app/runtime-check.log" >&2
  exit 1
fi
cat "$app/runtime-check.log" >&2
if grep -Fq 'Model quantization runtime' "$app/runtime-check.log"; then
  echo '检测制品与原生运行时不匹配，拒绝安装；不能通过屏蔽告警发布。' >&2
  exit 1
fi
rm -- "$app/runtime-check.log"
trap - EXIT
