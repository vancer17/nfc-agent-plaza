#!/bin/bash
# 只复制独立生产服务和明确列入清单的素材，禁止工作站数据库、模型缓存、历史任务及 .env 进入包内。
set -euo pipefail
web="${1:?请指定空的应用资源 web 目录}"
[[ "$web" = /* && ! -e "$web" && -f .next/standalone/server.js ]]
mkdir -p "$web/.next" "$web/node_modules" "$web/scripts/macos" "$web/src/config"
cp .next/standalone/{server.js,package.json} "$web/"
cp -R .next/standalone/.next/. "$web/.next/"
cp -R .next/standalone/node_modules/. "$web/node_modules/"
cp -R .next/static "$web/.next/"
cp -R public "$web/"
# Snowflake SDK 会携带其他平台的二进制。独立安装器只使用 Darwin arm64 插件。
binaries="$web/node_modules/snowflake-sdk/dist/lib/minicore/binaries"
if [[ "$(uname -sm)" = 'Darwin arm64' && -d "$binaries" ]]; then
  find "$binaries" -type f -name '*.node' ! -name '*.darwin-arm64.node' -delete
fi
for name in yaml zod playwright-core; do
  rm -rf "$web/node_modules/$name"
  cp -R "node_modules/$name" "$web/node_modules/"
done
cp src/config/runtime.ts "$web/src/config/"
# 运行时按 cwd 动态读取的提示词、剪辑工作进程及经营工具均不依赖源码检出。
rsync -aR --exclude='__pycache__' --exclude='tests/' --exclude='*.pyc' \
  src/server/a1/review-writing src/server/b2/review-reply scripts/a2-occ scripts/a2-cutout/{install.sh,render.py} scripts/monitor/vision \
  scripts/b1-field-photo scripts/macos/cutout.sh scripts/macos/{lan,launcher,media}.mjs scripts/macos/replay* \
  third-party/openchatcut third-party/site-selection third-party/qrcode LICENSE "$web/"
test -s "$web/src/server/a1/review-writing/initial.md"
test -s "$web/src/server/a1/review-writing/SKILL.md"
test -s "$web/src/server/b2/review-reply/SKILL.md"
