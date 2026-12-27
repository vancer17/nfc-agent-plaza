#!/bin/sh
# 读取只读挂载的私密 env 文件后启动主进程，避免密钥进入 Compose 文本或 docker inspect。
set -eu

for file in "${PLAZA_SECRET_ENV_FILE:-/run/secrets/plaza-web.env}"; do
  if [ -r "$file" ]; then
    set -a
    # 该文件由部署侧生成，使用 KEY=VALUE 的 POSIX env 格式。
    . "$file"
    set +a
  fi
done

exec "$@"
