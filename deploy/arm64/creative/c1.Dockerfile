# syntax=docker/dockerfile:1
# Context is the private build directory from prepare-c1.sh, never the deployed state.
FROM node:24-bookworm-slim AS worker
WORKDIR /app
COPY worker-lock.json /tmp/worker-lock.json
RUN node -e 'const zod=require("/tmp/worker-lock.json").packages["node_modules/zod"]; \
  const root={dependencies:{zod:zod.version}}; \
  require("fs").writeFileSync("package.json",JSON.stringify(root)); \
  require("fs").writeFileSync("package-lock.json",JSON.stringify({lockfileVersion:3,packages:{"":root,"node_modules/zod":zod}}))' \
  && npm ci --omit=dev --ignore-scripts --no-fund --no-audit && rm package-lock.json
COPY app/ ./
RUN node --input-type=module -e 'await import("./scripts/c1-worker/engine.mts"); await import("./src/server/c1/jobs.ts")'

FROM python:3.11-slim-bookworm AS deps
COPY requirements.txt /tmp/
# jieba only publishes a source distribution. All other packages must have ARM wheels.
# FunASR 0.3.2 eagerly imports the unrelated SenseVoice backend and its 700 MB Torch
# runtime. We use only the three ONNX models checked below.
RUN test "$(dpkg --print-architecture)" = arm64 \
  && python -m venv --without-pip /opt/c1/.venv \
  && python -m pip --python /opt/c1/.venv/bin/python install --no-cache-dir --no-compile \
       --require-hashes --only-binary=:all: --no-binary=jieba -r /tmp/requirements.txt \
  && cd /opt/c1/.venv/lib/python3.11/site-packages \
  && sed -i '/^from \.sensevoice_bin import SenseVoiceSmallONNX$/d' funasr_onnx/__init__.py \
  && rm -f imageio_ffmpeg/binaries/ffmpeg-* \
  && find . -name '__pycache__' -type d -prune -exec rm -rf {} +

FROM python:3.11-slim-bookworm
RUN apt-get update && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bubblewrap ca-certificates ffmpeg fonts-noto-cjk libgomp1 libsndfile1 \
      python3-numpy python3-pil tini tzdata util-linux \
  && mkdir -p /usr/lib64 /opt/c1/c1-asr \
  && bwrap --help | grep -q -- --disable-userns \
  && rm -rf /var/lib/apt/lists/*
COPY --from=worker /usr/local/bin/node /usr/local/bin/node
COPY --from=worker /app /app
COPY --from=deps /opt/c1/.venv /opt/c1/.venv
COPY upstream/ /opt/c1/upstream/
ENV C1_STORYLINE_HOME=/opt/c1 A2_DATA_DIR=/var/lib/plaza/a2-data SHOP_DATA_DIR=/var/lib/plaza/shop-data
WORKDIR /app
USER 1000:1000
RUN /opt/c1/.venv/bin/python -IB -c 'import av; from funasr_onnx import CT_Transformer, Fsmn_vad, Paraformer' \
  && /usr/bin/python3 -IB -c 'import numpy, PIL' \
  && node --input-type=module -e 'await import("./scripts/c1-worker/engine.mts")'
ENTRYPOINT ["/usr/bin/tini","--"]
CMD ["/usr/bin/flock","-F","-n","/var/lib/plaza/a2-data/c1.lock","node","--env-file=/run/secrets/c1.env","scripts/c1-worker/run.mts"]
