# syntax=docker/dockerfile:1.7
# 应用工厂私有 SQLPage 运行服务，构建上下文为仓库根目录，按目标架构提取原生 SQLPage。

FROM python:3.13-slim-bookworm AS upstream-amd64
# 官方固定版本与发行包摘要。构建期提取二进制，门店不下载依赖。
ADD --checksum=sha256:32be741bf3e5690888bc74af5eb89346144518fc768d50bfdff33f9f7292564f https://github.com/sqlpage/SQLPage/releases/download/v0.48.0/sqlpage-linux.tgz /tmp/upstream.tgz
RUN tar -C /opt -xzf /tmp/upstream.tgz sqlpage.bin && chmod 0555 /opt/sqlpage.bin

# v0.48.0 的 GitHub Linux 压缩包仅有 amd64。官方 OCI 多架构发行包提供 arm64 原生二进制。
FROM lovasoa/sqlpage:v0.48.0@sha256:ab972cb8e0090458f7d528c7fc41f2311c2daf6a8d7e1895cf4b4e7cd2d63c1f AS sqlpage
FROM scratch AS upstream-arm64
COPY --from=sqlpage --chmod=0555 /usr/local/bin/sqlpage /opt/sqlpage.bin

# 保持现有 amd64 基础系统。ARM 发行二进制要求 glibc >= 2.38，使用 trixie。
FROM python:3.13-slim-bookworm AS base-amd64
FROM python:3.13-slim-trixie AS base-arm64
# 老内核没有 Landlock，使用非特权用户和挂载命名空间隔离单个项目。
RUN apt-get update && apt-get install -y --no-install-recommends bubblewrap \
    && rm -rf /var/lib/apt/lists/*

FROM upstream-${TARGETARCH} AS upstream
FROM base-${TARGETARCH} AS runtime
# 两种架构共用 seccomp 约束与诊断工具。
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini tzdata curl sqlite3 libseccomp2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=upstream /opt/sqlpage.bin /opt/sqlpage
RUN /opt/sqlpage --version | grep -F '0.48.0'
WORKDIR /app
COPY deploy/app-factory/runtime/LICENSE.sqlpage /opt/LICENSE.sqlpage
COPY deploy/app-factory/runtime/daemon.py deploy/app-factory/runtime/project.py deploy/app-factory/runtime/processes.py deploy/app-factory/runtime/jail.py ./
ENV TZ=Asia/Shanghai PYTHONDONTWRITEBYTECODE=1
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--", "python", "daemon.py"]
