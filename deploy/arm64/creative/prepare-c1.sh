#!/usr/bin/env bash
# 当前 C1 是独立发布的进程，版本与 Web 不同。只导出运行路径，构建上下文不得包含工作区和客户资料。
set -euo pipefail
cd "$(dirname "$0")/../../.."
umask 022
dest="${RUNNER_TEMP:?}/plaza-c1"
worker=6470a66bf6ea406a4233e2e41dc98ea18cb74423
firered=c9e945215586f45c12a61c1951ee9a8e9c43a027
mkdir "$dest"
mkdir "$dest"/{app,upstream}
git archive "$worker" 'scripts/c1-worker/*.mts' ':!scripts/c1-worker/verify-conversation.mts' \
  'scripts/c1-storyline/*.py' ':!scripts/c1-storyline/test_*.py' \
  src/domain/c1/{studio,variants}.ts src/server/c1/{storage,jobs,charges,variants,eligibility}.ts |
  tar -x -C "$dest/app"
printf '{"type":"module"}\n' > "$dest/app/package.json"
git show "$worker:package-lock.json" > "$dest/worker-lock.json"
cp deploy/arm64/creative/requirements.txt "$dest/"
curl -fsSL --proto '=https' --retry 3 --max-time 180 \
  "https://codeload.github.com/FireRedTeam/FireRed-OpenStoryline/tar.gz/$firered" -o "$dest/source.tgz"
echo "e78b4e4adbe53e526b29b128940682fa5183b555b076a2b7e114cbba4f83b0c6  $dest/source.tgz" | sha256sum -c -
tar -xzf "$dest/source.tgz" --strip-components=1 -C "$dest/upstream"
git show "$worker:scripts/c1-storyline/agent.patch" | patch --batch -d "$dest/upstream" -p1
rm "$dest/source.tgz"
chmod -R a+rX "$dest"
