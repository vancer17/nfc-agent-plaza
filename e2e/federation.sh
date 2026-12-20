#!/bin/bash
# 由隔离试点协调进程传入双节点临时根目录。仅使用本机测试套接字，不连接现有工作台服务。
set -euo pipefail
umask 077
cd -- "$(dirname -- "$0")/.."
export FEDERATION_TEST_ROOT=${1:-${FEDERATION_TEST_ROOT:-}}
test -n "$FEDERATION_TEST_ROOT"
for step in {1..300}; do
    if [[ -S "$FEDERATION_TEST_ROOT/A/web.sock" && -S "$FEDERATION_TEST_ROOT/B/web.sock" ]]; then
        exec node node_modules/@playwright/test/cli.js test --config e2e/federation.config.ts
    fi
    sleep .1
done
echo '双节点临时服务未就绪' >&2
exit 1
