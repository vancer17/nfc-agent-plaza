#!/usr/bin/env bash
# 在开发机导出 Q1 部署清单。镜像、账户、密钥和店铺文件单独传输。
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
dest=$(realpath -m "${1:?请指定新目录}")
mkdir -m 700 "$dest"
mkdir -p "$dest"/{docker/entrypoints,config,deploy/arm64/creative,deploy/arm64/factory,deploy/config}
python3 deploy/arm64/render.py >"$dest/compose.yaml"
install -m 644 deploy/docker/entrypoints/{lianjing.sql,alidns.yaml} deploy/arm64/postgres.sh "$dest/docker/entrypoints/"
install -m 644 deploy/config/b1-worker-seccomp-arm64.json "$dest/config/"
install -m 644 deploy/config/b1-worker-seccomp-arm64.json "$dest/deploy/config/"
install -m 644 deploy/arm64/{Caddyfile,compose.lan.yaml} scripts/b1-worker/private-proc.py src/server/b1/app-server.ts "$dest/"
install -m 644 deploy/arm64/creative/{c1-seccomp.json,compose.yaml} "$dest/deploy/arm64/creative/"
install -m 755 deploy/arm64/creative/{check,check-occ}.sh "$dest/deploy/arm64/creative/"
install -m 644 deploy/arm64/factory/{compose,baserow}.yaml "$dest/deploy/arm64/factory/"
install -m 755 deploy/arm64/factory/restore-baserow.sh "$dest/deploy/arm64/factory/"
install -m 644 deploy/arm64/pg-counts.sql "$dest/"
install -m 755 deploy/arm64/import.sh "$dest/"
install -m 755 deploy/arm64/creative/prepare-q1.py "$dest/deploy/arm64/creative/"
install -Dm 644 scripts/deploy/lan_gateway.py "$dest/scripts/deploy/lan_gateway.py"
install -m 644 deploy/arm64/lan.py "$dest/deploy/arm64/"
install -m 755 deploy/arm64/{plaza-entry,check-entry.sh,check-login.sh} "$dest/deploy/arm64/"
install -Dm 644 scripts/monitor/gateway.mjs "$dest/scripts/monitor/gateway.mjs"
install -d "$dest/scripts/monitor/devices"
install -m 644 scripts/monitor/devices/{service,admission,manager,client}.py "$dest/scripts/monitor/devices/"
install -m 644 deploy/arm64/monitor_lan.py "$dest/deploy/arm64/"
install -m 755 deploy/arm64/plaza-monitor "$dest/deploy/arm64/"
