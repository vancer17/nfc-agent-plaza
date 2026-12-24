"""单个门店虚拟摄像头的稳定身份、访问网段与媒体地址。"""

from dataclasses import dataclass
from ipaddress import IPv4Address, IPv4Network
from urllib.parse import quote
from uuid import UUID


@dataclass(frozen=True, slots=True)
class Device:
    """单个机位的公开信息。设备身份独立于主机地址和凭据，两条编码共享同一个视频源。"""

    camera: str
    name: str
    host: str
    port: int
    uuid: str
    allowed: tuple[IPv4Network, ...]
    width: int = 1920
    height: int = 1080
    fps: int = 20
    rtsp_port: int = 8554

    def __post_init__(self) -> None:
        """拒绝不属于当前双机位的映射，所有对外地址只从部署配置派生。"""
        addr = IPv4Address(self.host)
        if (
            str(UUID(self.uuid)) != self.uuid
            or self.camera not in ("door", "area")
            or not addr.is_private
            or addr.is_loopback
            or addr.is_unspecified
            or addr.is_multicast
            or not self.allowed
            or any(n.prefixlen == 0 for n in self.allowed)
            or not 1024 <= self.port <= 65535
            or not 1024 <= self.rtsp_port <= 65535
        ):
            raise ValueError("虚拟设备配置无效")

    def permits(self, ip: str) -> bool:
        """发现和设备服务对来源地址应用同一组只读授权范围。"""
        try:
            sender = IPv4Address(ip)
        except ValueError:
            return False
        return any(sender in net for net in self.allowed)

    def endpoint(self, kind: str) -> str:
        """生成本机设备与媒体服务地址，不依赖外部请求头。"""
        if kind not in ("device", "media", "media2"):
            raise ValueError("未知服务")
        return f"http://{self.host}:{self.port}/onvif/{kind}_service"

    @property
    def xaddr(self) -> str:
        """供发现应答和客户端手动添加使用的设备地址。"""
        return self.endpoint("device")

    @property
    def scopes(self) -> tuple[str, ...]:
        """只通告已实现的视频编码服务及虚拟机位名称，不声明认证标志、音频或云台。"""
        return (
            "onvif://www.onvif.org/type/video_encoder",
            f"onvif://www.onvif.org/name/{quote(self.name, safe='')}",
            f"onvif://www.onvif.org/hardware/AgentPlaza-{self.camera}",
        )

    def stream(self, codec: str) -> str:
        """所有读者复用现有局域网服务的四条显式路径。"""
        if codec not in ("h264", "h265"):
            raise ValueError("不支持的编码")
        return f"rtsp://{self.host}:{self.rtsp_port}/{self.camera}/{codec}"
