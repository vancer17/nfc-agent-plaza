"""经营诊断边缘服务。仅处理门店本机的授权视频与健康状态，不依赖 Next.js。"""

from .changes import watch_directory
from .client import native_frames, native_length, sample_frames, status_updates
from .client import request as request_sample
from .config import MAX_CONFIG, private_dir, read_private, slug
from .decoder import DETAIL_SIZE, HEIGHT, MAX_AGE_NS, MAX_GAP_SECONDS, WIDTH
from .ipc import bind_local
from .operations import _revision as operation_revision
from .operations import active_inputs, preview_inputs, read_state
from .policy import Budget, cpu_percent, cpu_ticks, p95

__all__ = [
           "DETAIL_SIZE",
           "HEIGHT",
           "MAX_AGE_NS",
           "MAX_CONFIG",
           "MAX_GAP_SECONDS",
           "WIDTH",
           "Budget",
           "active_inputs",
           "bind_local",
           "cpu_percent",
           "cpu_ticks",
           "native_frames",
           "native_length",
           "operation_revision",
           "p95",
           "preview_inputs",
           "private_dir",
           "read_private",
           "read_state",
           "request_sample",
           "sample_frames",
           "slug",
           "status_updates",
           "watch_directory",
]
