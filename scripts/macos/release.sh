#!/bin/bash
# 在持有证书的 Mac 本机为已装配的私有安装器签名，绝不把私有安装器提交公证。
set -euo pipefail
umask 077
source_pkg="${1:?请指定已装配的私有包}"
identity="${MAC_INSTALLER_IDENTITY:?请提供 Developer ID Installer 身份}"
[[ "$(uname -s)" = Darwin && -z "${GITHUB_ACTIONS:-}" && -f "$source_pkg" ]]
private=$(cd "$(dirname "$source_pkg")" && pwd -P)
project=$(cd "$(dirname "$0")/../.." && pwd -P)
[[ "$private/" != "$project/"* ]]
output="$private/$(basename "$source_pkg" .pkg)-signed.pkg"
[[ ! -e "$output" && ! -L "$output" ]]
productsign --sign "$identity" --timestamp "$source_pkg" "$output"
chmod 600 "$output"
pkgutil --check-signature "$output"
shasum -a 256 "$output"
