# syntax=docker/dockerfile:1.7
# 应用工厂私有 SQLPage 运行服务，构建上下文为仓库根目录，目标为 Linux amd64。

FROM python:3.13-slim-bookworm AS upstream
# 官方固定版本与发行包摘要。构建期提取二进制，门店不下载依赖。
ADD --checksum=sha256:32be741bf3e5690888bc74af5eb89346144518fc768d50bfdff33f9f7292564f https://github.com/sqlpage/SQLPage/releases/download/v0.48.0/sqlpage-linux.tgz /tmp/upstream.tgz
RUN tar -C /opt -xzf /tmp/upstream.tgz sqlpage.bin && chmod 0555 /opt/sqlpage.bin

FROM python:3.13-slim-bookworm AS runtime
# 隔离由内核 Landlock 与 libseccomp 双重约束。诊断工具不进入生成应用的文件访问范围。
RUN apt-get update \
    && apt-get install -y --no-install-recommends tini tzdata curl sqlite3 libseccomp2 \
    && rm -rf /var/lib/apt/lists/*
COPY --from=upstream /opt/sqlpage.bin /opt/sqlpage
WORKDIR /app
COPY deploy/app-factory/runtime/LICENSE.sqlpage /opt/LICENSE.sqlpage
COPY deploy/app-factory/runtime/daemon.py deploy/app-factory/runtime/project.py deploy/app-factory/runtime/processes.py deploy/app-factory/runtime/jail.py ./
ENV TZ=Asia/Shanghai PYTHONDONTWRITEBYTECODE=1
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--", "python", "daemon.py"]
