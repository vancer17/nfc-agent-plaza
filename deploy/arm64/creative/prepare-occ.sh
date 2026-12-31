#!/usr/bin/env bash
# 开发机和 CI 共用。只复制指定提交的跟踪文件，所有二进制依赖必须来自锁文件的 Linux ARM64 包。
set -euo pipefail
revision=72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca
src=${OCC_SOURCE:-}
work=${RUNNER_TEMP:?请指定私有构建目录}
if [ -z "$src" ]; then
    src="$work/openchatcut"
    git init -q "$src"
    git -C "$src" fetch --depth=1 https://github.com/0xsline/OpenChatCut.git "$revision"
fi
mkdir "$work/occ"
git -C "$src" archive "$revision" | tar -C "$work/occ" -xf -
cd "$work/occ"
sed -i 's|https://registry.npmmirror.com/|https://registry.npmjs.org/|g' package-lock.json
npm ci --ignore-scripts --os=linux --cpu=arm64 --libc=glibc --prefer-offline --no-fund --no-audit --fetch-timeout=45000 --fetch-retries=2
ln -sf /usr/bin/ffmpeg node_modules/ffmpeg-static/ffmpeg
ln -sf /usr/bin/ffprobe node_modules/@ffprobe-installer/linux-arm64/ffprobe
file node_modules/@esbuild/linux-arm64/bin/esbuild | grep -F aarch64
test -d node_modules/@remotion/compositor-linux-arm64-gnu
# 上游桌面应用的桌面壳与本地推理依赖不参与 Web 编辑、导出和字幕合成。
tar --exclude='*.map' --exclude='./node_modules/onnxruntime-*' --exclude='./node_modules/@github' \
    --exclude='./node_modules/@huggingface' --exclude='./node_modules/electron' \
    --exclude='./node_modules/electron-builder' --exclude='./node_modules/electron-winstaller' \
    --exclude='./node_modules/@electron' --exclude='./node_modules/@oxlint' -cf "$work/occ.tar" .
