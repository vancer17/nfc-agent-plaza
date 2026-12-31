#!/bin/bash
# 在现有 Baserow 3.0.2 容器中执行在线逻辑备份。归档包含认证材料，严禁放在仓库或静态服务目录。
set -euo pipefail
umask 077
dest=${1:?请指定尚不存在的私有备份目录}
container=${2:-plaza-factory-baserow-1}
mkdir -m 700 -- "$dest"
cd "$dest"
# 工厂只有 baserow 业务库。若现场另有非系统库则停止，禁止遗漏后继续部署。
databases=$(docker exec -u postgres "$container" psql -XqAt -d postgres -c "SELECT datname FROM pg_database WHERE NOT datistemplate AND datname <> 'postgres'")
[[ "$databases" == baserow ]] || { echo "发现非预期的数据库组成，请人工核对。" >&2; exit 1; }
docker exec -u postgres "$container" pg_dumpall --globals-only > globals.sql
docker exec -u postgres "$container" pg_dump -Fc --create --lock-wait-timeout=10s baserow > baserow.dump
docker exec -i -u postgres "$container" pg_restore --list <baserow.dump >/dev/null
# 业务表由事务快照保存，不在运行中拷贝 PostgreSQL 物理文件。保留原始站点密钥及用户文件。
docker exec "$container" tar -C /baserow/data --numeric-owner --exclude=./postgres -czf - . > site.tar.gz
tar -tzf site.tar.gz >/dev/null
docker inspect "$container" --format '{{.Config.Image}}' > image.txt
date -u +%FT%TZ > snapshot-utc.txt
sha256sum baserow.dump globals.sql site.tar.gz image.txt snapshot-utc.txt > SHA256SUMS
sha256sum -c SHA256SUMS
