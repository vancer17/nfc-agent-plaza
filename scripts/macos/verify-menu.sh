#!/bin/bash
# Intel 托管机可独立交叉编译 Apple Silicon 菜单，使用同一套安装钩子验证临时钥匙串。
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" = true && "$(id -un)" = runner && "$(uname -sm)" = 'Darwin x86_64' ]]
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
app="/Applications/Agent Plaza.app"
support="$HOME/Library/Application Support/Agent Plaza"
[[ ! -e "$app" && ! -e "$support" ]]
if [[ "$1" = build ]]; then
  for arch in arm64 x86_64; do
    swiftc -swift-version 5 -O -target "$arch-apple-macos14.0" deploy/macos/app/*.swift -o "$work/$arch"
  done
  lipo -create "$work/arm64" "$work/x86_64" -output "$work/AgentPlaza"
  codesign --force --sign - "$work/AgentPlaza"
  codesign --verify --all-architectures "$work/AgentPlaza"
  lipo "$work/AgentPlaza" -verify_arch arm64 x86_64
  tar czf "$RUNNER_TEMP/menu.tar.gz" -C "$work" AgentPlaza
  exit 0
fi
[[ "$1" = install ]]
tar xzf "$RUNNER_TEMP/menu.tar.gz" -C "$work"
mkdir -p "$work/root$app/Contents/MacOS" "$work/hooks"
cp "$work/AgentPlaza" "$work/root$app/Contents/MacOS/"
cp deploy/macos/app/Info.plist "$work/root$app/Contents/"
cp deploy/macos/installer/postinstall "$work/hooks/"
python3 scripts/macos/personalize.py --slot "$work/hooks/demo.config"
pkgbuild --root "$work/root" --install-location / --scripts "$work/hooks" --identifier com.nfcagentplaza.verify --version 1 "$work/test.pkg"
umask 077
printf 'ALIBABA_API_KEY=ci-demo-alibaba\nB1_BAIDU_MAP_AK=ci-demo-baidu\nQWENPAW_DATA_API_TOKEN=exclude-me\n' > "$work/fake.env"
python3 scripts/macos/personalize.py --source "$work/test.pkg" --env "$work/fake.env" --output "$work/Install.pkg"
security create-keychain -p ephemeral "$work/check.keychain-db"
security unlock-keychain -p ephemeral "$work/check.keychain-db"
security default-keychain -d user -s "$work/check.keychain-db"
security list-keychains -d user -s "$work/check.keychain-db"
for stage in install upgrade; do
  sudo installer -verboseR -pkg "$work/Install.pkg" -target / || { tail -45 /var/log/install.log; exit 1; }
  test "$(stat -f%Lp "$support/bootstrap.env")" = 600
  "$app/Contents/MacOS/AgentPlaza" --check-bootstrap
  test ! -e "$support/bootstrap.env"
done
