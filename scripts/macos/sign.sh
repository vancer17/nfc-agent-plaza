#!/bin/bash
# 可选。使用当前 Mac 钥匙串的 Developer ID 逐层签名；公证前应用内不包含安装凭证。
set -euo pipefail
app="${1:?请提供本次构建的应用包}"
identity="${MAC_APP_IDENTITY:?请提供 Developer ID Application 身份}"
[[ "$(uname -s)" = Darwin && -d "$app/Contents/Resources" && -z "${GITHUB_ACTIONS:-}" ]]
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
cat > "$scratch/jit.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
  <key>com.apple.security.cs.allow-jit</key><true/>
</dict></plist>
PLIST
python3 - "$app/Contents/Resources" > "$scratch/objects" <<'PY'
from pathlib import Path
import subprocess, sys
# 只挑选 Mach-O 可执行程序、原生模块及动态库，跳过链接、资源和同魔数的 Java 类。
for item in Path(sys.argv[1]).rglob("*"):
    if item.is_symlink() or not item.is_file():
        continue
    with item.open("rb") as f:
        if f.read(4) not in (b"\xcf\xfa\xed\xfe", b"\xca\xfe\xba\xbe", b"\xca\xfe\xba\xbf"):
            continue
    if "Mach-O" in subprocess.check_output(["file", "-b", item], text=True):
        sys.stdout.buffer.write(bytes(item) + b"\0")
PY
options=(--force --timestamp --options runtime --sign "$identity")
while IFS= read -r -d '' object; do
  case "$object" in
    */bin/node|*/chrome-headless-shell) codesign "${options[@]}" --entitlements "$scratch/jit.plist" "$object" ;;
    *) codesign "${options[@]}" "$object" ;;
  esac
done < "$scratch/objects"
codesign "${options[@]}" "$app"
codesign --verify --deep --strict "$app"
if [[ -n "${MAC_NOTARY_PROFILE:-}" ]]; then
  ditto -c -k --keepParent "$app" "$scratch/neutral.zip"
  xcrun notarytool submit "$scratch/neutral.zip" --keychain-profile "$MAC_NOTARY_PROFILE" --wait
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
fi
