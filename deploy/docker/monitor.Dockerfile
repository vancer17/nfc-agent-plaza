# syntax=docker/dockerfile:1.7
# 监控媒体与推理镜像：打包 Python 服务、Node 网关、固定版本 MediaMTX 和 go2rtc。

FROM node:24-bookworm-slim AS node-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts

FROM python:3.13-slim-bookworm AS python-deps
WORKDIR /app
RUN apt-get update \
    && apt-get install --no-install-recommends -y build-essential \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/monitor/requirements.txt ./scripts/monitor/requirements.txt
COPY scripts/monitor/vision/requirements.txt ./scripts/monitor/vision/requirements.txt
RUN python -m venv /opt/plaza-venv \
    && /opt/plaza-venv/bin/pip install --no-cache-dir -r scripts/monitor/requirements.txt

FROM debian:bookworm-slim AS media-binaries
ARG TARGETARCH=amd64
RUN test "$TARGETARCH" = "amd64" \
    && apt-get update \
    && apt-get install --no-install-recommends -y ca-certificates curl tar \
    && rm -rf /var/lib/apt/lists/*
RUN curl -fsSL -o /tmp/mediamtx.tar.gz \
      https://github.com/bluenviron/mediamtx/releases/download/v1.23.0/mediamtx_v1.23.0_linux_amd64.tar.gz \
    && printf '%s  %s\n' cd82c51ba450f2a495a54e3a2780c63cfe06fc2686ef453171b71759f1c30bbc /tmp/mediamtx.tar.gz | sha256sum -c - \
    && tar -xzf /tmp/mediamtx.tar.gz -C /usr/local/bin mediamtx \
    && chmod 0755 /usr/local/bin/mediamtx \
    && curl -fsSL -o /usr/local/bin/go2rtc \
      https://github.com/AlexxIT/go2rtc/releases/download/v1.10.0/go2rtc_linux_amd64 \
    && printf '%s  %s\n' 4446615151954aa0dd107f69f93cbc643058d891c685c02ac93c385c67c5b922 /usr/local/bin/go2rtc | sha256sum -c - \
    && chmod 0755 /usr/local/bin/go2rtc

FROM python:3.13-slim-bookworm AS runtime
RUN apt-get update \
    && apt-get install --no-install-recommends -y \
        ca-certificates curl ffmpeg iproute2 iputils-ping libgl1 libglib2.0-0 openssh-client \
        libgomp1 tini tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 plaza \
    && useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin plaza

WORKDIR /app
ENV LANG=C.UTF-8 \
    LC_ALL=C.UTF-8 \
    PYTHONDONTWRITEBYTECODE=1 \
    TZ=Asia/Shanghai \
    PATH=/opt/plaza-venv/bin:/usr/local/bin:/usr/bin:/bin \
    MONITOR_MEDIAMTX_BIN=/usr/local/bin/mediamtx

COPY --from=node-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=node-deps /app/node_modules/yaml ./node_modules/yaml
COPY --from=node-deps /app/node_modules/zod ./node_modules/zod
COPY --from=node-deps /app/package.json ./package.json
COPY --from=python-deps /opt/plaza-venv /opt/plaza-venv
COPY --from=media-binaries /usr/local/bin/mediamtx /usr/local/bin/mediamtx
COPY --from=media-binaries /usr/local/bin/go2rtc /usr/local/bin/go2rtc
COPY scripts ./scripts
COPY src/config ./src/config
COPY src/server/monitor ./src/server/monitor
RUN chown -R plaza:plaza /app

USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--"]
