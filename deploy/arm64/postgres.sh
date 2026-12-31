#!/bin/sh
# 连镜专属 PostgreSQL 引导。只接受部署器写入的两个十六进制字段，不执行 env 文件内容。
set -eu
while IFS='=' read -r name value; do
    case "$name" in
        POSTGRES_PASSWORD|LIANJING_DB_PASSWORD) ;;
        *) exit 1 ;;
    esac
    case "$value" in *[!0-9a-f]*) exit 1 ;; esac
    test "${#value}" = 64
    export "$name=$value"
done </run/secrets/postgres.env
test -n "${POSTGRES_PASSWORD:-}" && test -n "${LIANJING_DB_PASSWORD:-}" || exit 1
# 兼容层只在单容器内共享，必须在真实数据卷上另取排他锁。
exec 9>>/var/lib/postgresql/data/.plaza-instance.lock
flock -n 9 || exit 1
exec /usr/local/bin/docker-entrypoint.sh postgres -c shared_memory_type=mmap -c dynamic_shared_memory_type=posix
