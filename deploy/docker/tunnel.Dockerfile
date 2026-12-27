# syntax=docker/dockerfile:1.7
# B1 私有隧道镜像：只携带 SSH 客户端，身份和主机密钥由只读凭证挂载。

FROM debian:bookworm-slim AS tools
# 首阶段准备固定的排障和 SSH 客户端安装包。
RUN rm -f /etc/apt/apt.conf.d/docker-clean && apt-get update && apt-get install --download-only --no-install-recommends -y \
    ca-certificates openssh-client tini tzdata && mkdir /packages && cp /var/cache/apt/archives/*.deb /packages/

FROM debian:bookworm-slim AS runtime
RUN --mount=type=bind,from=tools,source=/packages,target=/packages \
    apt-get install --no-install-recommends -y /packages/*.deb \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 1000 plaza \
    && useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin plaza

ENV TZ=Asia/Shanghai
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--"]
