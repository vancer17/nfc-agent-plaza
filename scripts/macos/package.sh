#!/bin/bash
# 从干净的主分支派生版本装配 Mac 应用和无凭证安装器。CI 构建从未读取演示凭证。
set -euo pipefail
[[ "$(uname -sm)" = "Darwin arm64" && "$(node -p 'process.versions.node.split(".")[0]')" = 24 ]]
export MACOSX_DEPLOYMENT_TARGET=14.0
out="$PWD/build"
app="$out/root/Applications/Agent Plaza.app"
contents="$app/Contents"
resources="$contents/Resources"
exe="$contents/MacOS/AgentPlaza"
[[ -f .next/standalone/server.js && -x "$out/multimedia/bin/ffmpeg" ]]
mkdir -p "$out" "$out/output"
rm -rf "$out/root" "$out/hooks"
mkdir -p "$contents/MacOS" "$resources/bin" "$out/hooks"
cp deploy/macos/app/Info.plist "$contents/"
version=$(git rev-list --count HEAD)
/usr/libexec/PlistBuddy -c "Set :CFBundleVersion $version" "$contents/Info.plist"
/usr/libexec/PlistBuddy -c "Set :CFBundleShortVersionString 1.0.$version" "$contents/Info.plist"
swiftc -swift-version 5 -O -target arm64-apple-macos14.0 deploy/macos/app/*.swift -o "$exe"
cp -R "$out/multimedia/." "$resources/"
cp deploy/macos/{README.md,media.md} "$resources/"
node_license="$(node -p 'require("node:path").resolve(process.execPath, "../../LICENSE")')"
if [[ -f "$node_license" ]]; then cp "$node_license" "$resources/NODE-LICENSE"; fi
cp "$(node -p process.execPath)" "$resources/bin/node"
curl -fsSL --retry 3 https://github.com/astral-sh/uv/releases/download/0.14.0/uv-aarch64-apple-darwin.tar.gz -o "$out/uv.tar.gz"
echo "9f29a3f22aff771cb5695eb5e3f77e359177e6d09ea0278b0aa3928ec6b63fb1  $out/uv.tar.gz" | shasum -a 256 -c -
tar -xzf "$out/uv.tar.gz" -C "$resources/bin" --strip-components 1 uv-aarch64-apple-darwin/uv
bash scripts/macos/web.sh "$resources/web"
bash scripts/macos/media-build.sh "$resources"
git rev-parse HEAD > "$resources/REVISION"
# 拦截错误打包的现场状态。依赖可能有自己的测试配置示例，不跟随越过应用目录的链接。
python3 - "$app" <<'PY'
import os, sys
from pathlib import Path
root = Path(sys.argv[1]).resolve()
for directory, subdirs, files in os.walk(root):
    for name in subdirs + files:
        item = Path(directory) / name
        if name in {'.env', '.env.local', '.env.production', '.shop-data', '.a2-data', 'plaza.env', 'bootstrap.env', '.git'} or name.endswith(('.sqlite', '.sqlite-wal', '.sqlite-shm', '.key')):
            raise SystemExit('禁止带入运行配置或用户数据 ' + str(item.relative_to(root)))
        if item.is_symlink() and not item.resolve().is_relative_to(root):
            raise SystemExit('应用中存在外部符号链接 ' + str(item.relative_to(root)))
PY
# 默认仅作本机临时签名，使 Apple Silicon Mach-O 可执行。证书发行路径先签名应用，装配后再由 release.sh 签名安装器。
if [[ -n "${MAC_APP_IDENTITY:-}" ]]; then
  bash scripts/macos/sign.sh "$app"
else
  codesign --force --sign - "$app"
fi
cp deploy/macos/installer/postinstall "$out/hooks/"
python3 scripts/macos/personalize.py --slot "$out/hooks/demo.config"
# 不追踪用户其他目录中的同名 App。原程序整包更新，用户目录不属于收据。
python3 - "$out/components.plist" <<'PY'
import plistlib,sys
with open(sys.argv[1], 'wb') as f:
    plistlib.dump([dict(BundleIsRelocatable=False, BundleIsVersionChecked=True,
        BundleHasStrictIdentifier=True, BundleOverwriteAction="upgrade",
        RootRelativeBundlePath="Applications/Agent Plaza.app")], f)
PY
pkgbuild --root "$out/root" --component-plist "$out/components.plist" --install-location / \
  --scripts "$out/hooks" --ownership recommended --identifier com.nfcagentplaza.demo.installer \
  --version "1.0.$version" "$out/output/Agent-Plaza-arm64.pkg"
(cd "$out/output"; shasum -a 256 Agent-Plaza-arm64.pkg > SHA256SUMS; git rev-parse HEAD > REVISION)
