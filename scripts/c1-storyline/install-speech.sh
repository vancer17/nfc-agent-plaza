#!/usr/bin/env bash
# C1 逐句编辑可选依赖。离线推理用 FunASR 官方量化模型，不改变 FireRed 公用环境。
set -euo pipefail
umask 077
home=${C1_STORYLINE_HOME:-"$HOME/.local/share/c1-storyline"}
python="$home/.venv/bin/python"
target="$home/c1-asr"
test -x "$python"
if [[ -e "$target" || -L "$target" ]]; then
  echo "识别环境已存在，保留原目录 $target" >&2
  exit 1
fi
temp=$(mktemp -d "$home/.c1-asr.XXXXXXXX")
trap 'rm -rf -- "$temp"' EXIT
UV_HTTP_TIMEOUT=300 uv pip install --python "$python" --target "$temp/packages" \
  funasr-onnx==0.3.2 onnxruntime==1.32.0 numpy==2.2.6 jieba==0.42.1 setuptools==80.9.0
mkdir "$temp"/{zh,vad,punc}

# 逐项锁定内容摘要，只下载模型数据与词表，不执行模型仓库的脚本。
while read -r checksum relative; do
  case "${relative%%/*}" in
    zh) model=speech_paraformer-large-vad-punc_asr_nat-zh-cn-16k-common-vocab8404-onnx ;;
    vad) model=speech_fsmn_vad_zh-cn-16k-common-onnx ;;
    punc) model=punc_ct-transformer_zh-cn-common-vocab272727-onnx ;;
  esac
  curl -fsSL --proto '=https' --retry 3 --max-time 480 \
    "https://www.modelscope.cn/models/iic/$model/resolve/master/${relative##*/}" -o "$temp/$relative"
  echo "$checksum  $temp/$relative" | sha256sum -c -
done <<'SHA256'
29b3c740a2c0cfc6b308126d31d7f265fa2be74f3bb095cd2f143ea970896ae5  zh/am.mvn
4f35265cc3c6dd906a2668b62847183e441310d82df6438bace9b8f6dab3bf7d  zh/config.yaml
80fa5c8a87f5ae77ea2dc233ad220b9415343c8681d538e59f019f2acc837694  zh/model_quant.onnx
2b20c2b12572d682afff84ce1c8d560f67b8b32a4c1f21567411d141ed352127  zh/tokens.json
6820fef9687708c4fc3fab2530179c8fcea6262daa25514380056cd8f6eb1754  vad/am.mvn
2ef334f2d7776edd86ed696296774f87550206c256bfabc597872ad861831589  vad/config.yaml
5289eb2aa3c9af2d7a4284bcfa7c3ceb81d360814ed4203239b6c5d0569da8a1  vad/model_quant.onnx
a56ec10925b06fa976ad51af373396be2b13e1eb8dc62a5426b5adebaba7071d  punc/config.yaml
e6cd8399bf7d0e75f8d9af4a107310e1968ecab1d50135e765b8f0265b27a83d  punc/model_quant.onnx
c960ab87bccea4aa15cf49a59f71973c2c330b46668048cd8da253749ec71ee3  punc/tokens.json
SHA256
PYTHONPATH="$temp/packages" "$python" -B -c 'from funasr_onnx import Paraformer, Fsmn_vad, CT_Transformer'
mv -T "$temp" "$target"
