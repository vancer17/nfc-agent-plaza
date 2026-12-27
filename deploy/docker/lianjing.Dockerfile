# syntax=docker/dockerfile:1.7
# A2 连镜发布镜像。仅在 CI 或独立开发环境构建，生产主机不下载源码、不安装 Go。

FROM golang:1.27-bookworm AS builder
WORKDIR /src
# 直接使用集成说明中的固定提交和累计补丁摘要作为版本锁，拒绝缺失或不匹配的源码。
COPY third-party/lianjing/ /integration/
RUN set -eu; \
    commit="$(sed -nE 's/^本集成固定.*提交 `([a-f0-9]{40})`.*/\1/p' /integration/README.md)"; \
    digest="$(sed -nE 's/^本集成固定.*SHA-256 为 `([a-f0-9]{64})`.*/\1/p' /integration/README.md)"; \
    test "${#commit}" = 40 && test "${#digest}" = 64; \
    echo "$digest  /integration/visit-diary.patch" | sha256sum -c -; \
    git init -q; \
    git fetch -q --depth=1 https://github.com/zaylora/video-canvas.git "$commit"; \
    git checkout -q --detach FETCH_HEAD; \
    test "$(git rev-parse HEAD)" = "$commit"; \
    git apply /integration/visit-diary.patch; \
    git apply /integration/container.patch

WORKDIR /src/backend
# 上游通过 go:embed 打包迁移和内置 JS 插件，插件执行器由同一二进制使用 spawn 子进程启动。
ENV CGO_ENABLED=0
RUN --mount=type=cache,target=/go/pkg/mod \
    --mount=type=cache,target=/root/.cache/go-build \
    set -eu; \
    test -s migrations/0094_marketing_project_idempotency.sql; \
    test -s migrations/0095_marketing_project_key.notx.sql; \
    test -s plugins/alibaba-video.js; \
    go mod download; go mod verify; \
    go test -trimpath ./internal/tests/provider/plugin -run '^TestAlibabaVideoWan3VisitTextOmitsMedia$' -count=1; \
    go build -trimpath -ldflags "-s -w -X video-canvas/pkg/version.Version=nfc-visit-diary -X video-canvas/pkg/version.GitCommit=$(git rev-parse HEAD)" -o /out/server ./cmd/server; \
    sed -E 's#^  filename: logs/app.log.*#  filename: ""#' configs/config.yaml > /out/config.yaml

FROM python:3.13-slim-bookworm AS runtime
# 仅保留运行和排障工具，输出到容器日志；可写业务目录由 Compose 单独挂载。
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl ffmpeg fonts-noto-cjk tini tzdata \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 plaza \
    && useradd --uid 1000 --gid plaza --no-create-home --shell /usr/sbin/nologin plaza
WORKDIR /app
ENV TZ=Asia/Shanghai HOME=/tmp PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1
COPY --from=builder /out/server /app/server
COPY --from=builder /out/config.yaml /app/configs/config.yaml
COPY --from=builder /src/LICENSE /app/licenses/LICENSE
COPY --from=builder /src/backend/internal/marketing/methods/NOTICE.md /app/licenses/NOTICE.md
COPY scripts/a2-generation/container.py scripts/a2-generation/lianjing.py scripts/a2-generation/bailian.py /app/
USER 1000:1000
EXPOSE 38180
ENTRYPOINT ["/usr/bin/tini", "--", "python", "-B", "/app/container.py"]
CMD ["server"]
