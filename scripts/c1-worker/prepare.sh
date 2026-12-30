#!/usr/bin/env bash
# 将工作进程安装到独立版本目录，不改变当前指针、密钥或现有服务。
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
target=${1:?请提供未占用的绝对版本目录}
[[ "$target" = /* && ! -e "$target" && ! -L "$target" ]]
node -e 'if (+process.versions.node.split(".")[0] < 24) throw Error("请使用 Node 24 或更新版本")'
mkdir -p "$(dirname "$target")"
temp=$(mktemp -d "$target.tmp.XXXXXXXX")
trap 'rm -rf -- "$temp"' EXIT
mkdir -p "$temp"/{scripts/c1-worker,scripts/c1-storyline,src/server/c1,src/domain/c1,node_modules}
cp "$(command -v node)" "$temp/node"
git ls-files -z -- 'scripts/c1-worker/*.mts' 'scripts/c1-worker/plaza-c1.service' ':!scripts/c1-worker/verify-conversation.mts' |
  xargs -0 cp -t "$temp/scripts/c1-worker/"
git ls-files -z -- 'scripts/c1-storyline/*.py' ':!scripts/c1-storyline/test_*.py' |
  xargs -0 cp -t "$temp/scripts/c1-storyline/"
cp src/domain/c1/{studio,variants}.ts "$temp/src/domain/c1/"
cp src/server/c1/{storage,jobs,charges,variants,eligibility}.ts "$temp/src/server/c1/"
cp -R node_modules/zod "$temp/node_modules/"
printf '{"type":"module"}\n' > "$temp/package.json"
(cd "$temp" && ./node --input-type=module -e 'await import("./scripts/c1-worker/engine.mts"); await import("./src/server/c1/jobs.ts")')
mv -T "$temp" "$target"
