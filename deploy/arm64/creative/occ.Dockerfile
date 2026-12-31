# syntax=docker/dockerfile:1
# Export with buildx --output type=local,dest=... and mount the directory read-only in Web.
FROM node:24-bookworm AS occ
ARG REV=72ddb3300cda4ed31cbd0bccbfc94fb29b8cffca
WORKDIR /opt/occ
RUN test "$(dpkg --print-architecture)" = arm64 \
  && git init -q && git fetch -q --depth=1 https://github.com/0xsline/OpenChatCut.git "$REV" \
  && git checkout -q --detach FETCH_HEAD && test "$(git rev-parse HEAD)" = "$REV" && rm -rf .git
# Keep the CLI, editor, tsx and Remotion compositor. Never download Electron, desktop
# inference runtimes or bundled ffmpeg binaries. Web already provides Chromium and ffmpeg.
# 保留上游锁定的完整性摘要，避免海外 runner 反复等待区域镜像超时。
RUN sed -i 's|https://registry.npmmirror.com/|https://registry.npmjs.org/|g' package-lock.json \
  && npm ci --ignore-scripts --no-audit --no-fund --fetch-retries=2 --fetch-timeout=45000 \
  && ln -sf /usr/bin/ffmpeg node_modules/ffmpeg-static/ffmpeg \
  && ln -sf /usr/bin/ffprobe node_modules/@ffprobe-installer/linux-arm64/ffprobe \
  && rm -rf node_modules/@github node_modules/@huggingface node_modules/onnxruntime-* \
       node_modules/electron node_modules/electron-builder node_modules/electron-winstaller node_modules/@electron node_modules/@oxlint \
       node_modules/@remotion/compositor-linux-arm64-musl \
  && find node_modules -type f -name '*.map' -delete \
  && test -x node_modules/@esbuild/linux-arm64/bin/esbuild \
  && test -d node_modules/@remotion/compositor-linux-arm64-gnu \
  && node --import tsx --input-type=module -e 'if (process.arch!=="arm64") process.exit(1); \
     for (const file of ["src/editor/store.ts","src/editor/timelineTypes.ts","cli/store.ts","server/plugins/project-store.ts"]) await import("./"+file)' \
  && timeout 30 node --import tsx cli/main.ts render --help >/dev/null

FROM scratch
COPY --from=occ /opt/occ/ /
