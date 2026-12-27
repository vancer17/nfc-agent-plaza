"""门店监控旁路分析。入口与回放独立于媒体网关和浏览器。"""

import os

# 在导入推理库前限制数值库隐式并行，给播放与解码留出 CPU。
os.environ["OMP_NUM_THREADS"] = os.environ["OPENBLAS_NUM_THREADS"] = "1"
os.environ["MPLBACKEND"] = "Agg"
