#!/bin/bash
# 用同版官方镜像离线重建 Baserow 数据。Q1 使用部署包自带的 PostgreSQL 共享内存适配。
# 默认使用一次性卷。显式指定 --new-volume 或 --q1 时仅向新路径写入，拒绝覆盖已有数据。
set -euo pipefail
umask 077
cd "${1:?请指定 archive-baserow.sh 生成的备份目录}"
sha256sum --check --strict SHA256SUMS
image=baserow/baserow:3.0.2@sha256:0e69c80d50a508ad39b12837523b02ed86c95fd707ab757c9defcadf04411977
# 只启动已核准版本，不执行备份文件指定的程序。
mounts=()
volume=/baserow/data
if [[ $# == 2 && $2 == --new-volume ]]; then
  volume="$(docker volume create):/baserow/data"
  echo "新建恢复卷 ${volume%:*}，失败时请人工清理此卷。"
elif [[ $# == 2 && $2 == --q1 ]]; then
  image=baserow/baserow:3.0.2
  # Docker 离线 load 保留配置 ID，核对对应的官方 arm64 镜像，不允许拉取浮动版本。
  [[ "$(docker image inspect "$image" --format '{{.Id}}')" == sha256:d6fedcfb9e1609e04022832984f9776c0906e3a496f90b04bbebb69772a9d014 ]]
  mounts=(--mount 'type=bind,src=/opt/plaza-q1/pg-shmem.so,dst=/opt/plaza/pg-shmem.so,readonly'
          --mount 'type=bind,src=/opt/plaza-q1/pg-preload,dst=/etc/ld.so.preload,readonly')
  mkdir -m 700 /var/lib/plaza-q1/baserow
  volume=/var/lib/plaza-q1/baserow:/baserow/data
elif [[ $# != 1 ]]; then
  echo '用法：restore-baserow.sh 私有备份目录 [--new-volume | --q1]' >&2
  exit 2
fi
# 用临时容器的标准输入传递受保护备份。数据库仅监听私有 UNIX 套接字。
tar cf - globals.sql baserow.dump site.tar.gz | docker run --rm -i --network none --read-only \
  --security-opt no-new-privileges --tmpfs /tmp:rw,nosuid,nodev,noexec,size=256m -v "$volume" \
  "${mounts[@]}" --entrypoint /bin/bash "$image" -ec '
    set -euo pipefail
    umask 077
    cd /tmp
    export PATH="/usr/lib/postgresql/15/bin:$PATH" PGDATA=/baserow/data/postgres PGHOST=/tmp
    tar xf -
    tar xzf site.tar.gz -C /baserow/data --numeric-owner
    test ! -e "$PGDATA"
    install -d -m 700 -o postgres -g postgres "$PGDATA"
    pg() { runuser -u postgres -- "$@"; }
    pg initdb -D "$PGDATA" --locale=C.UTF-8 --auth-local=peer --auth-host=scram-sha-256 >/dev/null
    pg pg_ctl -l /tmp/pg.log -o "-k /tmp -h \"\"" -w start >/dev/null
    # initdb 已创建 postgres，仅跳过该 CREATE，角色属性和密码照常恢复。
    sed "/^CREATE ROLE postgres;$/d" globals.sql | pg psql -Xq -v ON_ERROR_STOP=1 -d postgres 2>/tmp/roles.log
    pg psql -Xq -v ON_ERROR_STOP=1 -d postgres -c "CREATE EXTENSION IF NOT EXISTS vector"
    pg pg_restore --exit-on-error --create --dbname=postgres <baserow.dump
    pg psql -XqAt -v ON_ERROR_STOP=1 -d baserow -c "SELECT trashed,count(*) FROM database_table GROUP BY trashed"
    pg pg_ctl -m fast -w stop >/dev/null
    # 与同版官方初始化脚本保持一致，否则首次启动会复制模板集群并覆盖恢复后的库。
    pg touch "$PGDATA/baserow_db_setup" "$PGDATA/pgvector_extension_setup"
    echo Baserow恢复校验完成
  '
