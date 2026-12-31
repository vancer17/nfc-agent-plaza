#!/bin/sh
# 脱网且不挂载私有数据库、素材、密钥。使用与队列进程相同的两层隔离和本地模型。
set -eu
cd "$(dirname "$0")"
docker run --rm -i --network none --user "${PLAZA_UID:-1000}:${PLAZA_GID:-1000}" \
  --read-only --cap-drop ALL --security-opt no-new-privileges --security-opt systempaths=unconfined \
  --security-opt "seccomp=${C1_SECCOMP:-$PWD/c1-seccomp.json}" \
  --cpus 3 --memory 3g --ulimit memlock=65536:65536 --cgroup-parent=/plaza-q1-c1 --tmpfs /tmp:rw,nodev,noexec,nosuid,size=64m,mode=1777 \
  --mount type=bind,source=/sys/fs/cgroup/unified/plaza-q1-c1/compute/cgroup.procs,target=/run/c1-procs \
  --mount "type=bind,source=${C1_RUNTIME:-/opt/plaza-q1/c1-runtime}/engine.mts,target=/app/scripts/c1-worker/engine.mts,readonly" \
  --mount "type=bind,source=${C1_RUNTIME:-/opt/plaza-q1/c1-runtime}/computation.py,target=/app/scripts/c1-storyline/computation.py,readonly" \
  --mount "type=bind,source=${PLAZA_STATE_ROOT:-/var/lib/plaza-q1}/c1-asr,target=/opt/c1/c1-asr,readonly" \
  --env HOME=/tmp "${PLAZA_C1_IMAGE:?请指定已校验的 C1 ARM64 镜像}" node --input-type=module <<'JS'
import {execFileSync} from "node:child_process";
import {checkEngine} from "./scripts/c1-worker/engine.mts";
const home = process.env.C1_STORYLINE_HOME;
const environment = {
  C1_STORYLINE_HOME: home, PATH: "/usr/bin:/bin", HOME: "/tmp", TMPDIR: "/tmp", LANG: "C.UTF-8",
  OMP_NUM_THREADS: "2", OPENBLAS_NUM_THREADS: "2", PYTHONDONTWRITEBYTECODE: "1"
};
await checkEngine({home, scripts: "/app/scripts/c1-storyline", environment});
console.log("C1 engine, FFmpeg, fonts and isolated computation OK");
execFileSync(home + "/.venv/bin/python", ["-IB", "-c", `
from pathlib import Path
import numpy as np
from funasr_onnx import CT_Transformer, Fsmn_vad, Paraformer
models = Path("/opt/c1/c1-asr")
options = dict(quantize=True, intra_op_num_threads=2)
vad = Fsmn_vad(models / "vad", **options)
assert not vad(np.zeros(16000, dtype=np.float32))[0]
speech = Paraformer(models / "zh", **options)
punc = CT_Transformer(models / "punc", **options)
assert punc("门 店 正 常 营 业")[0]
print("C1 VAD, ASR and punctuation models OK")
`], {env: environment, stdio: "inherit", timeout: 120000});
JS
