#!/bin/bash
# 仅在准备机运行。按固定镜像、摘要和版本准备下一次离线安装所需的全部文件。
set -euo pipefail
umask 077
if [[ $# -lt 1 || $# -gt 2 || $EUID == 0 || ( $# == 2 && $2 != --appearance && $2 != --test ) ]]; then
  echo '用法：以普通用户执行 bash traffic-models.sh 新建资源目录 [--appearance|--test]' >&2
  exit 2
fi
[[ ! -e "$1" && ! -L "$1" ]]
dest=$(realpath -- "$1")
stage=$(mktemp -d "$(dirname -- "$dest")/.traffic.XXXXXXXX")
trap 'rm -rf -- "$stage"' EXIT
cd "$(dirname -- "$0")"
mkdir "$stage/files"
# 从同一 Linux amd64 镜像取官方插件、依赖和对应的 CPython ABI。运行机不依赖容器。
image=intel/dlstreamer@sha256:ea227cab5f8d58914a9bfa3053629f6b310143fe8be0dee6642cfe41ccf9d95e
docker run --rm -i --platform linux/amd64 --network none --read-only --cap-drop ALL \
  --security-opt no-new-privileges --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,size=640m \
  -e HOME=/tmp "$image" bash -s <<'IMAGE' > "$stage/files/traffic-cpu.tar"
set -eu
umask 022
cd /tmp
mkdir -p cpu/{lib,plugins,typelib,bin,python}
d=/opt/intel/dlstreamer
s=$d/gstreamer
o=/opt/intel/openvino_genai/runtime/lib/intel64
cp -L "$s"/bin/gstreamer-1.0/gst-plugin-scanner "$s"/bin/gst-inspect-1.0 cpu/bin
cp -L "$d"/lib/libgstvideoanalytics.so "$s"/lib/gstreamer-1.0/libgst{app,coreelements}.so cpu/plugins
cp -L "$d"/lib/libdlstreamer_gst_meta.so "$d"/opencv/lib/libopencv_{imgproc,geometry,core,imgcodecs,flann}.so.501 cpu/lib
cp -L "$s"/lib/lib{gstreamer,gstva,gstapp,gstcodecparsers,gstaudio,gstanalytics,gstallocators,gstvideo,gstbase,gsttag}-1.0.so.0 cpu/lib
cp -L "$o"/libopenvino{,_genai,_gguf_frontend,_ir_frontend}.so.2650 "$o"/libopenvino_intel_cpu_plugin.so cpu/lib
# gstva 即使只执行CPU检测也会链接VA；与插件捆绑同镜像ABI，不能借用宿主机旧libva。
cp -L /usr/lib/x86_64-linux-gnu/lib{tbb.so.12,va.so.2,va-drm.so.2,drm.so.2} cpu/lib
cp -L "$d"/lib/girepository-1.0/DLStreamerMeta-1.0.typelib "$s"/lib/girepository-1.0/{Gst,GstAnalytics,GstApp,GstAudio,GstVideo,GstBase}-1.0.typelib cpu/typelib
cp -r "$d"/python/gstgva /usr/local/lib/python3.12/dist-packages/gi cpu/python
cp -r "$s"/lib/python3/dist-packages/gi/overrides/. cpu/python/gi/overrides/
cp -r /opt/intel/openvino_genai/docs/licensing cpu/
cp /usr/share/doc/libtbb12/copyright cpu/licensing/tbb
cp /usr/share/doc/libva2/copyright cpu/licensing/va
cp /usr/share/doc/libdrm2/copyright cpu/licensing/drm
cp /usr/share/doc/python3.12/copyright cpu/licensing/python
cp /usr/bin/python3.12 cpu/bin/
cp -r /usr/lib/python3.12 cpu/lib/
# 只带运行需要的标准库，去掉指向原容器 /etc 的定制入口和开发文件。
tar --sort=name --mtime=@0 --format=gnu --owner=0 --group=0 --numeric-owner \
  --exclude='__pycache__' --exclude='sitecustomize.py' --exclude='config-3.12-*' -cf - cpu
IMAGE

python3 -I -m venv "$stage/downloader"
for version in 3.12 3.13; do
  "$stage/downloader/bin/python" -I -m pip download --disable-pip-version-check --require-hashes \
    --only-binary=:all: --python-version "$version" --abi "cp${version/./}" \
    -r monitor-requirements.txt -d "$stage/files"
done

fetch() {
  curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 20 --max-time 120 \
    --retry 3 --retry-all-errors --retry-max-time 240 \
    "$1/$2" --output "$stage/files/$2"
}
source=https://huggingface.co/OpenVINO/yolox_s-fp16-ov/resolve/705ebdde51846a8f4d04a0d5d263bad72423440e
optional=()
for ext in xml bin; do
  fetch "$source" "yolox_s.$ext"
done
if [[ $# == 2 ]]; then
  optional=(--appearance)
  name=person-reidentification-retail-0288
  base=https://storage.openvinotoolkit.org/repositories/open_model_zoo/2023.0/models_bin/1
  for ext in xml bin; do
    fetch "$base/$name/FP32" "$name.$ext"
  done
fi
if [[ ${2:-} == --test ]]; then
  sample=https://raw.githubusercontent.com/openvinotoolkit/open_model_zoo/master/models/intel/person-detection-0203
  fetch "$sample/assets" person-detection-0203.png
  mv "$stage/files/person-detection-0203.png" "$stage/files/sample.png"
  printf '%s  %s\n' 547b7edfd912beb7f9197b1ba0abf4ec74a9cbd96997ec9fccfa9a3622c4f7b6a58400a615d38247983577bd4c19b675 \
    "$stage/files/sample.png" | sha384sum -c -
fi

# 用实际离线安装流程验证归档、权重摘要和 CPU 前向推理，失败不发布目录。
bash traffic-runtime.sh "$stage/check" "$stage/files" "${optional[@]}"
mv -Tn -- "$stage/files" "$dest"
[[ ! -e "$stage/files" ]]
echo "已核验客流 CPU 离线资源 $dest"
