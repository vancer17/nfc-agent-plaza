#!/usr/bin/env bash
# 在 Q1 首次落地快照，不替换已经提供过服务的门店数据。只允许重建尚未启用的连镜预演库。
set -euo pipefail
umask 077
cd /opt/plaza-q1
data=/var/lib/plaza-q1
etc=/etc/plaza-q1
src=$data/incoming
test "$(id -u)" = 0
test "$1" = --first-import
test "$(realpath "$src")" = "$src"
test -f "$src/data/shop-data/shops.sqlite"
test ! -e "$data/shop-data"
test ! -e "$data/lianjing/storage"
test ! -e "$etc/secrets"
test ! -e "$etc/config"
test -z "$(docker ps -aq --filter name=^/plaza-q1-web-1$)"
test -z "$(docker ps -aq --filter name=^/plaza-q1-lianjing-1$)"
test -z "$(docker ps -q --filter label=com.docker.compose.project=nfc-agent-plaza)"
test -z "$(docker ps -q --filter label=com.docker.compose.project=plaza-b1-classic)"
test "$(docker inspect plaza-q1-lianjing-db-1 --format '{{.State.Health.Status}}')" = healthy
test "$(docker inspect plaza-q1-lianjing-db-1 --format '{{range .Mounts}}{{if eq .Destination "/var/lib/postgresql/data"}}{{.Source}}{{end}}{{end}}')" = "$data/lianjing/postgres"
(cd "$src" && sha256sum -c SHA256SUMS > verify.log)
cmp "$src/data/generated/postgres.env" "$data/generated/postgres.env"
test -z "$(find "$data/app-factory/sql-data" -mindepth 1 ! -name owner.lock -print -quit)"
test -z "$(find "$src" -type l -print -quit)"
# Docker 使用私有网络的独立数据库，回滚不会动开发机、旧项目或 Baserow。
docker exec -i plaza-q1-lianjing-db-1 pg_restore --clean --if-exists --single-transaction --exit-on-error \
    -U postgres -d nfc_lianjing < "$src/lianjing.dump"
docker exec -i plaza-q1-lianjing-db-1 psql -XqAt -v ON_ERROR_STOP=1 -U postgres -d nfc_lianjing \
    <pg-counts.sql >"$src/restored.txt"
cmp "$src/pg-counts.txt" "$src/restored.txt"
wc -l "$src/restored.txt" "$src/verify.log"
chown -R 1000:1000 "$src/data" "$src/etc"
for path in shop-data a2-data b1-threads models runtime c1-engine lianjing/storage app-factory/web.env; do
    test ! -e "$data/$path"
    mv "$src/data/$path" "$data/$path"
done
cp -a "$src/data/app-factory/sql-data/." "$data/app-factory/sql-data/"
for path in "$src/data/generated/"*; do
    if [ "$(basename "$path")" != postgres.env ]; then mv "$path" "$data/generated/"; fi
done
mv "$src/etc/config" "$src/etc/secrets" "$etc/"
mv "$src" "$data/import-record"
