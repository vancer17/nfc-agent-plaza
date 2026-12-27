"""标准机位独立的回环中继。每种码流只有一个按需发布者，所有下游复用同一份静音输入。"""

import re
import secrets
import sys
import time
from pathlib import Path

from ..capture.service import read_private
from ..site_config import _write
from .media import with_credentials
from .sharing import Relay

PORT = 18563


def local(alias: str) -> str:
    """工作台、客流和局域网分发只能拿到此无设备凭据的临时回环入口。"""
    if not re.fullmatch("[0-9a-f]{32}", alias):
        raise ValueError("中继标识无效")
    return f"rtsp://127.0.0.1:{PORT}/{alias}"


class Broker:
    """将机位配置翻译成专用的 MediaMTX 按需任务，停用和撤销时只回收对应任务。"""

    def __init__(self, directory: Path) -> None:
        """任务配置位于容器私有 tmpfs，不放入可由 Web 读取的目录。"""
        self.folder = directory / "jobs"
        self.folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        self.relay = Relay(directory / "broker")
        self.password = secrets.token_hex(32)
        self.configuration: dict = {}

    def _job(self, paths: dict, channel: dict, profile: dict, alias: str, source: str, encode: bool) -> Path:
        """命令行仅包含程序路径与随机任务标识，禁止将设备输入插入命令或环境变量。"""
        local(alias)
        revision = channel["revision"]
        if not re.fullmatch("[0-9a-f]{16}", revision) or alias in paths:
            raise ValueError("中继任务冲突")
        job = self.folder / f"{alias}-{revision}.json"
        _write(job, {
            "source": source, "destination": f"rtsp://writer:{self.password}@127.0.0.1:{PORT}/{alias}",
            "convert": encode, "maxInputs": 16, "maxEncoders": 2,
            **{key: profile[key] for key in ("width", "height", "fps", "codec")},
        })
        paths[alias] = {
            "source": "publisher", "overridePublisher": False,
            "runOnDemand": f"{sys.executable} -B -m scripts.monitor.devices.media {job}",
            "runOnDemandStartTimeout": "15s", "runOnDemandCloseAfter": "5s",
            "runOnDemandRestart": False,
        }
        return job

    def apply(self, devices: list[dict]) -> None:
        """同一路启用转换时保留独立原流路径，编码器不向录像机发起第二个连接。"""
        paths: dict = {}
        keep = set()
        for device in devices:
            for channel in device["channels"]:
                if not channel["enabled"]:
                    continue
                for quality, profile in channel["profiles"].items():
                    source = with_credentials(channel[quality], device)
                    if profile["convert"]:
                        keep.add(self._job(paths, channel, profile, profile["raw"], source, False))
                        source = local(profile["raw"])
                    keep.add(self._job(paths, channel, profile, profile["alias"], source, profile["convert"]))
        configuration = {
            "rtspAddress": f"127.0.0.1:{PORT}", "rtspTransports": ["tcp"],
            "rtmp": False, "hls": False, "webrtc": False, "srt": False, "moq": False,
            "authInternalUsers": [
                {"user": "any", "ips": ["127.0.0.1"], "permissions": [{"action": "read"}]},
                {"user": "writer", "pass": self.password, "ips": ["127.0.0.1"], "permissions": [{"action": "publish"}]},
            ],
            "paths": paths,
        }
        if paths:
            self.relay.apply(configuration)
        else:
            self.relay.close()
        self.configuration = configuration if paths else {}
        for path in self.folder.iterdir():
            if path.suffix in (".json", ".status") and path.with_suffix(".json") not in keep:
                path.unlink(missing_ok=True)

    def status(self, channel: dict) -> str:
        """最近有有效帧才显示在线。空闲无读者时不为探活开启新会话。"""
        if not channel["enabled"]:
            return "disabled"
        states = set()
        for profile in channel["profiles"].values():
            for alias in (profile["alias"], profile.get("raw")):
                if not alias:
                    continue
                file = self.folder / f"{alias}-{channel['revision']}.status"
                try:
                    record = read_private(file)
                except FileNotFoundError:
                    continue
                if record["status"] != "ready" or (alias == profile["alias"] and record["at"] > time.time() - 10):
                    states.add(record["status"])
        return next((state for state in ("auth", "ready", "offline") if state in states), "unknown")

    def check(self) -> None:
        """进程退出后只恢复本机按需路径，空闲时不上拉。"""
        if self.configuration:
            self.relay.apply(self.configuration)

    def close(self) -> None:
        """容器退出前结束标准设备任务。"""
        self.relay.close()
