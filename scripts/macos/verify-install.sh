#!/bin/bash
# 仅限临时的 GitHub 托管 Apple Silicon 主机。使用固定假值执行与私有装配相同的流程。
set -euo pipefail
[[ "${GITHUB_ACTIONS:-}" = true && "$(uname -sm)" = 'Darwin arm64' && "$(id -un)" = runner ]]
app="/Applications/Agent Plaza.app"
support="$HOME/Library/Application Support/Agent Plaza"
test ! -e "$app" && test ! -e "$support" || exit 1
umask 077
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
printf 'ALIBABA_API_KEY=ci-demo-alibaba\nB1_BAIDU_MAP_AK=ci-demo-baidu\nQWENPAW_DATA_API_TOKEN=exclude-me\n' > "$work/fake.env"
python3 scripts/macos/personalize.py --source build/output/Agent-Plaza-arm64.pkg --env "$work/fake.env" --output "$work/Install.pkg"
sudo installer -verboseR -pkg "$work/Install.pkg" -target / || { tail -45 /var/log/install.log; exit 1; }
resources="$app/Contents/Resources"
executable="$app/Contents/MacOS/AgentPlaza"
test "$(cat "$resources/REVISION")" = "$(git rev-parse HEAD)"
test "$(stat -f%Lp "$support/bootstrap.env")" = 600
! grep -q 'exclude-me' "$support/bootstrap.env" || exit 1
security create-keychain -p ephemeral "$work/check.keychain-db"
security unlock-keychain -p ephemeral "$work/check.keychain-db"
security default-keychain -d user -s "$work/check.keychain-db"
security list-keychains -d user -s "$work/check.keychain-db"
"$executable" --check-bootstrap
test ! -e "$support/bootstrap.env"
node scripts/macos/verify-service.mjs "$resources" "$executable"
node scripts/macos/media-smoke.mjs "$resources"
(
  cd "$resources/web"
  export PLAZA_DEMO_HOME="$work/vision" PATH="$resources/bin:/usr/bin:/bin:/usr/sbin:/sbin" PYTHONDONTWRITEBYTECODE=1
  node scripts/macos/replay-smoke.mjs
)
# 再安装同一构建，检查程序升级不会替换演示工作目录。
echo ok > "$support/keep"
sudo installer -verboseR -pkg "$work/Install.pkg" -target / || { tail -45 /var/log/install.log; exit 1; }
test "$(cat "$support/keep")" = ok
"$executable" --check-bootstrap
