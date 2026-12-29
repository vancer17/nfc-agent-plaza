# syntax=docker/dockerfile:1.7
# Agent Plaza 工作台镜像：在 CI 多阶段构建，运行时仅携带生产依赖和必要工具。

FROM node:24-bookworm-slim AS node-deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci

FROM node-deps AS builder
COPY . .
RUN npm run build && npm prune --omit=dev --ignore-scripts && rm -rf .next/cache

FROM python:3.13-slim-bookworm AS vision-deps
WORKDIR /app
RUN apt-get update \
    && apt-get install --no-install-recommends -y build-essential git \
    && rm -rf /var/lib/apt/lists/*
COPY scripts/b1-field-photo/requirements.txt ./requirements.txt
RUN python -m venv /opt/b1-vision \
    && /opt/b1-vision/bin/pip install --no-cache-dir -r requirements.txt

FROM python:3.13-slim-bookworm AS runtime
# 验收工具保留在镜像内，生产容器仍以只读根文件系统和非 root 身份运行。
RUN apt-get update \
    && apt-get install --no-install-recommends -y \
        ca-certificates chromium curl ffmpeg fonts-noto-cjk tini tzdata \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    TZ=Asia/Shanghai \
    PATH=/opt/b1-vision/bin:/usr/local/bin:/usr/sbin:/usr/bin:/bin

COPY --from=builder /app/.next ./.next
COPY --from=builder /app/node_modules ./node_modules
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/public ./public
COPY --from=builder /app/scripts ./scripts
COPY --from=builder /app/third-party ./third-party
COPY --from=builder /app/src/config ./src/config
# B1 按轮生成只读快照，Node 子进程从源码加载导出函数及门店和监控领域定义。
COPY --from=builder /app/src/domain/b1/evidence.ts ./src/domain/b1/
COPY --from=builder /app/src/domain/monitor.ts /app/src/domain/monitor-analytics.ts /app/src/domain/monitor-tree.ts /app/src/domain/traffic-display.ts ./src/domain/
COPY --from=builder /app/src/server/b1/group-snapshot.ts /app/src/server/b1/shop-snapshot.ts /app/src/server/b1/traffic.ts ./src/server/b1/
# 离线会话退役复用资料保护和事务，运行服务不持有旧凭据。
COPY --from=builder /app/src/server/request.ts ./src/server/
COPY --from=builder /app/src/server/b1/history-store.ts /app/src/server/b1/workspace-purge.ts /app/src/server/b1/workspace-storage.ts ./src/server/b1/
# 多页资料由隔离的 Node 进程解析和统计，只携带固定查询入口、解析器和运行所需的契约。
COPY --from=builder /app/src/domain/b1/workspace.ts ./src/domain/b1/
COPY --from=builder /app/src/server/b1/dataset-worker.ts /app/src/server/b1/dataset-schema.ts /app/src/server/b1/dataset-parse.ts /app/src/server/b1/dataset-analysis.ts ./src/server/b1/
COPY --from=builder /app/src/server/monitor/display.ts ./src/server/monitor/
COPY --from=builder /app/src/server/a1/review-writing ./src/server/a1/review-writing
COPY --from=builder /app/src/server/b2/review-reply ./src/server/b2/review-reply
# 配置预检直接使用生成器的指令读取入口，运行镜像保留上游来源及许可。
COPY --from=builder /app/src/server/b2/instructions.ts ./src/server/b2/
COPY --from=node-deps /usr/local/bin/node /usr/local/bin/node
COPY --from=vision-deps /opt/b1-vision /opt/b1-vision
RUN groupadd --gid 1000 plaza \
    && useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin plaza

USER 1000:1000
EXPOSE 3189
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "--import", "./scripts/deploy/load-secrets.mts", "node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", "3189"]
