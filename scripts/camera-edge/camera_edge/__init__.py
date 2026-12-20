"""经营诊断边缘服务。仅处理门店本机的授权视频与健康状态，不依赖 Next.js。"""

from .config import private_dir
from .ipc import bind_local
from .operations import active_inputs

__all__ = ["active_inputs", "bind_local", "private_dir"]
