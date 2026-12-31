# syntax=docker/dockerfile:1.7
# B1 独立执行镜像只携带任务协议、MCP 客户端和固定版本的原生程序，不包含站点源码和业务库。

FROM node:24-bookworm-slim AS dependencies
WORKDIR /app
COPY package.json package-lock.json ./
# 沿用工作台锁文件，仅安装执行入口直接使用的三个包和它们的生产依赖。
RUN node -p 'const d = require("./package.json").dependencies; JSON.stringify({type: "module", dependencies: {zod: d.zod, yaml: d.yaml, "@modelcontextprotocol/sdk": d["@modelcontextprotocol/sdk"]}})' > worker.json \
    && mv worker.json package.json \
    && npm ci --ignore-scripts --omit=dev --no-audit --no-fund
# 按目标平台选择同一版本的原生程序。两个架构的发布包独立校验，不使用宿主机架构推断。
ARG TARGETARCH
RUN set -eu; \
    case "$TARGETARCH" in \
      amd64) platform=x64; triple=x86_64; digest=27834356eb39a264c22bea2737e6bc28551c5e63f675d737141fc53e292b1907c8539789c8c67fe60bb96efa78f7ef696dbbf1d98c0ee950ccaa64fe6ab73242 ;; \
      arm64) platform=arm64; triple=aarch64; digest=f1b881aa3e572eb8df0753ca079fd69598ca506850f24a110558b908847083ded95e571dd37f6f8b327780e7ebff7cffd2c51a23ef51c7c19512d4be7ec439b0 ;; \
      *) echo "不支持的 Codex 架构 $TARGETARCH" >&2; exit 1 ;; \
    esac; \
    archive="$(npm pack --silent --ignore-scripts "@openai/codex@0.180.0-linux-$platform")"; \
    echo "$digest  $archive" | sha512sum -c -; \
    tar -xzf "$archive" --strip-components=4 "package/vendor/$triple-unknown-linux-musl/bin/codex"
ADD --checksum=sha256:d17f227e4df5da1600391338865ce0f3055211760a36688f816941d58232d8dc https://raw.githubusercontent.com/openai/codex/rust-v0.180.0/LICENSE /app/LICENSE
ADD --checksum=sha256:9d71575ecfd9a843fc1677b0efb08053c6ba9fd686a0de1a6f5382fd3c220915 https://raw.githubusercontent.com/openai/codex/rust-v0.180.0/NOTICE /app/NOTICE

# PDFium 含平台相关的共享库。由 BuildKit 仅获取目标平台对应的 wheel。
FROM scratch AS pdfium-amd64
ADD --checksum=sha256:d0267f03985910f8e43e7b59047a8e89a26c64d842c7f30e3328f560edcb2f98 https://files.pythonhosted.org/packages/b9/53/cd274fdf1992f05bfd748f9b59748857367bb7782f4105ad18d867464b0d/pypdfium2-5.16.1-py3-none-manylinux_2_17_x86_64.manylinux2014_x86_64.whl /tmp/pdf.whl

FROM scratch AS pdfium-arm64
ADD --checksum=sha256:79cdfe0c2eb9c51748742f644530493199f7e3714a4eff906e895ac2b7c447cc https://files.pythonhosted.org/packages/fa/93/101c80a8f2b543078d65321a0ccc3f4ce97f7d1f9d19cdf3f1de02085221/pypdfium2-5.16.1-py3-none-manylinux_2_17_aarch64.manylinux2014_aarch64.whl /tmp/pdf.whl

FROM pdfium-${TARGETARCH} AS pdfium

FROM node:24-bookworm-slim AS runtime
# systemd 只提供沙箱回环的两个套接字工具，容器 PID 1 由 tini 管理。
RUN apt-get update \
    && apt-get install --no-install-recommends -y bubblewrap ca-certificates curl systemd tini tzdata \
    && apt-get install --no-install-recommends -y libseccomp2 python3-pandas python3-openpyxl python3-xlrd python3-docx \
        python3-xlsxwriter python3-typing-extensions python3-pypdf2 python3-pil python3-matplotlib python3-reportlab fonts-wqy-zenhei \
    && rm -rf /var/lib/apt/lists/* \
    && test -x /usr/bin/systemd-socket-activate && test -x /usr/lib/systemd/systemd-socket-proxyd
# bookworm 未提供 python-pptx 二进制包。只解开已固定摘要的纯 Python wheel，不执行安装脚本。
ADD --checksum=sha256:d8f7bee1bd568a9b6e9dd9ee595c07bcd5421a559d8eb625235c981c80654141 https://files.pythonhosted.org/packages/39/d1/7f5efd277441dadded29413973b444b8e71d0e2af9433dc9ac3769608265/python_pptx-1.0.1-py3-none-any.whl /tmp/pptx.whl
COPY --from=pdfium /tmp/pdf.whl /tmp/pdf.whl
RUN python3 -m zipfile -e /tmp/pdf.whl /usr/lib/python3/dist-packages && rm /tmp/pdf.whl \
    && python3 -m zipfile -e /tmp/pptx.whl /usr/lib/python3/dist-packages && rm /tmp/pptx.whl \
    && python3 -c 'import pandas,openpyxl,xlrd,docx,pptx,PyPDF2,PIL,sqlite3,pypdfium2,matplotlib,reportlab'
WORKDIR /app
COPY src/domain/b1/analysis.ts src/domain/b1/workspace.ts ./src/domain/b1/
COPY src/server/b1/analysis-worker.ts ./src/server/b1/
COPY --from=dependencies /app/node_modules ./node_modules
COPY --from=dependencies /app/package.json ./
COPY --from=dependencies --chmod=0555 /app/codex /opt/codex/codex
COPY --from=dependencies --chmod=0444 /app/LICENSE /app/NOTICE /opt/codex/
COPY scripts/b1-worker/run.mts scripts/b1-worker/probe.mts ./scripts/b1-worker/
# 工厂单独运行此入口，仅共享私有 Unix 套接字，沿用同一套原生依赖与隔离策略。
COPY deploy/app-factory/sandbox.mts ./deploy/app-factory/
COPY scripts/deploy/secrets.mts ./scripts/deploy/
COPY src/config/runtime.ts ./src/config/
COPY src/config/factory-sql-budget.ts ./src/config/
COPY src/domain/b1/execution.ts src/domain/b1/chat-copy.ts ./src/domain/b1/
COPY src/server/request.ts ./src/server/
COPY src/server/b1/executor.ts src/server/b1/app-server.ts src/server/b1/app-server-protocol.ts src/server/b1/chat-copy-worker.ts ./src/server/b1/
COPY src/test/b1-responses.ts ./src/test/
ENV TZ=Asia/Shanghai NODE_ENV=production B1_CODEX_BINARY=/opt/codex/codex
USER 1000:1000
ENTRYPOINT ["/usr/bin/tini", "--", "node", "scripts/b1-worker/run.mts"]
