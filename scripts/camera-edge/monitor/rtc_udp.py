"""商家监控桥专用 UDP 绑定。仅约束本进程事件循环，不改动第三方 ICE 实现或主机端口策略。"""

import asyncio
import errno
import ipaddress
import logging
import re
import socket
from collections.abc import Callable
from functools import partial
from urllib.parse import urlsplit

_LOG = logging.getLogger(__name__)
_LAN = tuple(ipaddress.IPv4Network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))


class MediaLoop(asyncio.SelectorEventLoop):
    """本桥只使用 Unix 流套接字及 ICE 数据报。由内核独占绑定，每个对端关闭时同步归还端口。"""

    def __init__(self, host: str, ports: range) -> None:
        """保存本站的可用地址与端口区间；启动阶段不申请套接字。"""
        super().__init__()
        self.host = host
        self.ports = ports

    async def create_datagram_endpoint[T: asyncio.BaseProtocol](
        self, protocol_factory: Callable[[], T], local_addr: tuple[str, int] | str | None = None,
        remote_addr: tuple[str, int] | str | None = None, **options: object,
    ) -> tuple[asyncio.DatagramTransport, T]:
        """aioice 逐个尝试本机网卡。以 OSError 跳过无关候选，禁止通配地址、端口复用和任意出站。"""
        if local_addr != (self.host, 0) or remote_addr is not None or options:
            raise OSError(errno.EADDRNOTAVAIL, "非本站媒体候选")
        for port in self.ports:
            try:
                return await super().create_datagram_endpoint(
                    protocol_factory, local_addr=(self.host, port), family=socket.AF_INET,
                )
            except OSError as error:
                if error.errno != errno.EADDRINUSE:
                    _LOG.warning("WebRTC 本地 UDP 绑定失败 errno=%s", error.errno)
                    raise
        _LOG.warning("WebRTC 本地 UDP 端口池已满 capacity=%d", len(self.ports))
        raise OSError(errno.EADDRINUSE, "媒体端口已满")


def media_loop_factory(origin: str, spec: str) -> Callable[[], MediaLoop]:
    """部署时仅接受同源站点的内网 IPv4 和最多 64 个非特权 UDP 端口，避免无界重试。"""
    target = urlsplit(origin)
    host = ipaddress.IPv4Address(target.hostname or "")
    if target.scheme != "https" or not any(host in network for network in _LAN):
        raise ValueError("需要本站内网 IPv4")
    if not re.fullmatch(r"[1-9][0-9]{3,4}-[1-9][0-9]{3,4}", spec):
        raise ValueError("端口段须为 起始端口-结束端口")
    first, last = (int(port) for port in spec.split("-"))
    if not 1024 <= first <= last <= 65535 or last - first >= 64:
        raise ValueError("媒体端口段越界")
    return partial(MediaLoop, str(host), range(first, last + 1))
