"""门店客流分析。按需装载 CPU 依赖，不改变采集进程。"""

from .config import load_plan
from .sharing_store import LocalSource, SharingStore, SourceInvalid, Summary
from .store import WINDOW, Store
from .types import Event

__all__ = ["WINDOW", "Event", "LocalSource", "SharingStore", "SourceInvalid", "Store", "Summary", "load_plan"]
