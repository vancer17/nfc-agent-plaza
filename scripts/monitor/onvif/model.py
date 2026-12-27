"""单个门店虚拟摄像头的稳定身份、访问网段与媒体地址。"""

import re
from dataclasses import dataclass
from ipaddress import IPv4Address, IPv4Network
from urllib.parse import quote
from uuid import UUID


@dataclass(frozen=True, slots=True)
class Device:
    """机位的公开信息。固定机位兼容既有双流，新增机位仅暴露实际可用编码。"""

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
    codecs: tuple[str, ...] = ("h264", "h265")
    # 原有固定通道使用项目编码器，直通的视频不承诺 Baseline 和固定 GOP。
    fixed_encoder: bool = True

    def __post_init__(self) -> None:
        """只接受固定机位及管理器分配的机位编号，防止路径注入和伪造配置。"""
        addr = IPv4Address(self.host)
        if (
            str(UUID(self.uuid)) != self.uuid
            or not re.fullmatch(r"door|area|cam[0-9a-f]{16}", self.camera)
            or not self.name or len(self.name) > 128 or not self.name.isprintable()
            or self.codecs not in (("h264",), ("h264", "h265"))
            or any(type(n) is not int or not 1 <= n <= 16384 for n in (self.width, self.height))
            or type(self.fps) is not int or not 1 <= self.fps <= 240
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

    @property
    def announces(self) -> bool:
        """仅固定机位发送组播上线与下线公告，动态设备只对获授权的请求源单播。"""
        return self.camera in ("door", "area")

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
        """读者仅可获取本机位已发布的显式路径。"""
        if codec not in self.codecs:
            raise ValueError("不支持的编码")
        return f"rtsp://{self.host}:{self.rtsp_port}/{self.camera}/{codec}"
