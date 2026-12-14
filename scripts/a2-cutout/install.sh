#!/usr/bin/env bash
# Debian 13+。先安装 ffmpeg curl git g++ pkg-config python3-onnx libopencv-dev libonnxruntime-dev。
# 安装至部署服务账户的私有目录，源码副本及其许可证随程序保留。
set -euo pipefail
umask 077
runtime="${A2_CUTOUT_RUNTIME:-$HOME/.local/share/a2-cutout}"
rev=118f2a35b3f7a9360c02d943448b9f0d01db4e06
mkdir -p "$runtime"/{bin,models,download}
source_dir="$runtime/upstream"
if [[ ! -e "$source_dir/.git" ]]; then
  git init -q "$source_dir"
  git -C "$source_dir" remote add origin https://github.com/Mvp2o-ai/cuttingfloor.git
fi
if [[ "$(git -C "$source_dir" rev-parse --verify HEAD 2>/dev/null || true)" != "$rev" ]]; then
  git -C "$source_dir" fetch --depth=1 origin "$rev"
  git -C "$source_dir" checkout --detach "$rev"
fi
models="$runtime/models"
matrix_tmp="$(mktemp -d "$runtime/modnet-build.XXXXXXXX")"
trap 'rm -rf -- "$matrix_tmp"' EXIT
download() {
  local name=$1 digest=$2 url=$3 output="$runtime/download/$1"
  if [[ -f "$output" ]] && echo "$digest  $output" | sha256sum --status -c -; then return; fi
  curl -fLsS --retry 3 --retry-all-errors -o "$output.part" "$url"
  echo "$digest  $output.part" | sha256sum -c -
  mv "$output.part" "$output"
}
download modnet.onnx 07c308cf0fc7e6e8b2065a12ed7fc07e1de8febb7dc7839d7b7f15dd66584df9 \
 https://huggingface.co/Xenova/modnet/resolve/fa2fa546052fba4c08921230a26cc69a333fca12/onnx/model.onnx
download birefnet-lite.onnx 5600024376f572a557870a5eb0afb1e5961636bef4e1e22132025467d0f03333 \
 https://huggingface.co/onnx-community/BiRefNet_lite-ONNX/resolve/de15b22ba131738a16dff04aab8bdf8dc32e3ac1/onnx/model.onnx
/usr/bin/python3 "$source_dir/tools/vision/modnet-static.py" "$runtime/download/modnet.onnx" "$matrix_tmp"
for aspect in square landscape portrait; do mv "$matrix_tmp/modnet-$aspect.onnx" "$models/modnet-$aspect.onnx"; done
ln -sfn ../download/birefnet-lite.onnx "$models/birefnet-lite.onnx"
g++ -O2 -std=c++17 "$source_dir/tools/vision/vision.cpp" -o "$runtime/bin/cf-vision.new" $(pkg-config --cflags --libs opencv4)
g++ -O2 -std=c++17 "$source_dir/tools/vision/segment.cpp" -o "$runtime/bin/cf-segment.new" $(pkg-config --cflags --libs opencv4 libonnxruntime)
mv "$runtime/bin/cf-vision.new" "$runtime/bin/cf-vision"
mv "$runtime/bin/cf-segment.new" "$runtime/bin/cf-segment"
echo "cuttingfloor $rev – MODNet / BiRefNet installed in $runtime"
