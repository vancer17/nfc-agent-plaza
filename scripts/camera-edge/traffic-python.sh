#!/bin/bash
# 仅对正式分析、离线回放及其子进程生效，避免系统 GStreamer 插件与锁定 ABI 混用。
set -euo pipefail
cpu=$(cd -- "$(dirname -- "$0")/cpu" && pwd -P)
export LD_LIBRARY_PATH="$cpu/lib" GI_TYPELIB_PATH="$cpu/typelib"
export GST_PLUGIN_SYSTEM_PATH_1_0="" GST_PLUGIN_PATH_1_0="$cpu/plugins"
export GST_PLUGIN_SCANNER_1_0="$cpu/bin/gst-plugin-scanner" GST_REGISTRY_1_0="$cpu/registry.bin"
# 服务使用 -E，派生的 Python 命令继承环境；两处均须能处理中文机位与 JSON。
export PYTHONUTF8=1 OPENVINO_TELEMETRY_OPTOUT=1
export OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 MKL_NUM_THREADS=1
exec "$cpu/venv/bin/python" -X utf8 -s "$@"
