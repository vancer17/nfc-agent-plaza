#!/usr/bin/env bash
# 演示版媒体运行环境。从项目根目录执行，以 App 资源目录为唯一参数。
# 构建机须完成 npm ci。所有路径均可搬迁，运行时不下载浏览器或渲染依赖。
set -euo pipefail
resources="${1:?请提供 Contents/Resources 绝对路径}"
[[ "$resources" = /* && -d "$resources/bin" && "$(uname -sm)" = "Darwin arm64" ]]
[[ -x "$resources/bin/ffmpeg" && -x "$resources/bin/ffprobe" ]]
[[ "$(node -p 'process.versions.node.split(".")[0]')" = 24 ]]
engine="$resources/media/openchatcut"
commit=72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca
temp=$(mktemp -d)
# macOS 的 /var 指向 /private/var。npm 与打包器必须使用同一个实际项目路径。
temp=$(cd "$temp" && pwd -P)
trap 'rm -r "$temp"' EXIT
mkdir -p "$resources/media"
[[ ! -e "$engine" && ! -e "$resources/media/chromium" ]]

# 仅给 Web 的私有 PATH 提供等价进程锁，不修改宿主或现有 Linux 入口。
xcrun clang -Wall -Werror -O2 -arch arm64 -mmacosx-version-min=14 \
  deploy/macos/media-lock.c -o "$resources/bin/flock"

# 安装项目锁定的 Chromium 无头版本，保留附带的许可证及运行库。
export PLAYWRIGHT_BROWSERS_PATH="$temp/browser"
node node_modules/playwright-core/cli.js install --only-shell chromium
shell="$PLAYWRIGHT_BROWSERS_PATH/chromium_headless_shell-$(node -p 'require("./node_modules/playwright-core/browsers.json").browsers.find(x=>x.name==="chromium-headless-shell").revision')/chrome-headless-shell-mac-arm64"
test -x "$shell/chrome-headless-shell"
mv "$shell" "$resources/media/chromium"

# 固定上游提交与锁文件。只带入渲染源码、字体与图形资源，排除开发机、样片和音乐。
git init -q "$temp/source"
git -C "$temp/source" remote add origin https://github.com/0xsline/OpenChatCut.git
git -C "$temp/source" fetch --depth=1 --filter=blob:none origin "$commit"
test "$(git -C "$temp/source" rev-parse FETCH_HEAD)" = "$commit"
mkdir "$temp/stage"
git -C "$temp/source" archive "$commit" -- cli remotion src server shared config assets/fonts assets/luts \
  assets/branding assets/model-capabilities assets/templates assets/icons.svg assets/thumbnails \
  'tsconfig*.json' 'LICENSE*' package.json package-lock.json | tar -x -C "$temp/stage"
# 预编译渲染网页，运行时复制到任务目录。安装在 /Applications 后无需写入应用包。
(
  cd -P "$temp/stage"
  npm ci --no-audit --no-fund --ignore-scripts
  node --input-type=module -e 'import { prebuildServeBundle } from "./remotion/serve-bundle.mjs"; await prebuildServeBundle(process.cwd()+"/plaza-render")'
)
# Web 只执行 CLI 和渲染器，不装桌面 IDE、本地语音模型或 Copilot 等无消费者的大型模块。
rsync -a --exclude='/node_modules/.bin' --exclude='/node_modules/.cache' \
  --exclude=/node_modules/{@github,@huggingface,onnxruntime-node,onnxruntime-web,electron-winstaller,electron,electron-builder,@oxlint,oxlint,typescript-language-server,@mediapipe} \
  --exclude=/node_modules/ffmpeg-static/ffmpeg --exclude=/node_modules/@ffprobe-installer/darwin-arm64/ffprobe \
  "$temp/stage/" "$engine/"
mkdir -p "$engine/public"
ln -s ../../../../bin/ffmpeg "$engine/node_modules/ffmpeg-static/ffmpeg"
ln -s ../../../../../bin/ffprobe "$engine/node_modules/@ffprobe-installer/darwin-arm64/ffprobe"
test -x "$engine/node_modules/ffmpeg-static/ffmpeg"
test -x "$engine/node_modules/@ffprobe-installer/darwin-arm64/ffprobe"
printf '%s\n' "$commit" > "$engine/UPSTREAM"
