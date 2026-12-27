"""监控进程共享的本机端口契约。配置生成、健康检查和旧的独立视觉服务沿用同一默认值。"""

from dataclasses import dataclass
from typing import Any


def port(value: object, name: str) -> int:
    """校验非特权服务端口，拒绝布尔值和越界端口。"""
    if type(value) is not int or not 1024 <= value <= 65535:
        raise ValueError(f"{name} 必须是 1024 至 65535 的整数")
    return value


@dataclass(frozen=True, slots=True)
class MonitorPorts:
    """网关的信令、取流、媒体端口与视觉快照端口。"""

    signaling: int = 18889
    rtsp: int = 18554
    media: int = 18189
    snapshot: int = 18555

    @classmethod
    def from_monitor(cls, monitor: dict[str, Any]) -> "MonitorPorts":
        """从站点策略读取网关和视觉参数，禁止内部取流或认证发往非回环地址。"""
        gateway = monitor.get("gateway", {})
        vision = monitor.get("vision", {})
        if not isinstance(gateway, dict) or not isinstance(vision, dict):
            raise ValueError("monitor.gateway 和 monitor.vision 必须是对象")
        if gateway.get("host", "127.0.0.1") != "127.0.0.1":
            raise ValueError("monitor.gateway.host 只允许 127.0.0.1")
        defaults = cls()
        return cls(
            port(gateway.get("signalingPort", defaults.signaling), "monitor.gateway.signalingPort"),
            port(gateway.get("rtspPort", defaults.rtsp), "monitor.gateway.rtspPort"),
            port(gateway.get("mediaPort", defaults.media), "monitor.gateway.mediaPort"),
            port(vision.get("snapshotPort", defaults.snapshot), "monitor.vision.snapshotPort"),
        )
