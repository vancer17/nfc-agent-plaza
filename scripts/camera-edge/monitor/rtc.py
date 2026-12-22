"""只出不进的局域网视频订阅。信令由同源控制会话承载，浏览器不能指定网关出站目标。"""

import asyncio
import ipaddress
import logging
from collections.abc import Awaitable, Callable

import av
from aiortc import (
    MediaStreamTrack,
    RTCConfiguration,
    RTCPeerConnection,
    RTCRtpSender,
    RTCSessionDescription,
)
from aiortc.mediastreams import MediaStreamError
from aiortc.sdp import SessionDescription

from .rtc_udp import MediaLoop
from .video import CLOCK, Chunk, Viewer

_LOG = logging.getLogger(__name__)


def _offer(sdp: str) -> RTCSessionDescription:
    """仅保留单轨只收提议。由浏览器先做 ICE 连通检查，服务端不拨打 SDP 中任意地址。"""
    offer = SessionDescription.parse(sdp)
    if len(offer.media) != 1:
        raise ValueError("仅支持一路视频")
    track = offer.media[0]
    if (track.kind != "video" or track.direction != "recvonly" or track.profile != "UDP/TLS/RTP/SAVPF"
            or not track.rtcp_mux or not track.dtls or not track.ice or not track.ice.usernameFragment
            or not track.ice.password or track.ice.iceLite):
        raise ValueError("视频提议无效")
    track.ice_candidates.clear()
    track.ice_candidates_complete = False
    return RTCSessionDescription(str(offer), "offer")


def _answer(sdp: str, hostname: str) -> tuple[str, int]:
    """仅转发真实的本站候选和已绑定端口。回环开发或域名入口只允许内网候选。"""
    answer = SessionDescription.parse(sdp)
    track = answer.media[0]
    loop = asyncio.get_running_loop()
    try:
        host = ipaddress.ip_address(hostname)
    except ValueError:
        host = None
    track.ice_candidates = [
        c for c in track.ice_candidates if c.type == "host" and c.protocol.lower() == "udp"
        and (not isinstance(loop, MediaLoop) or (c.ip == loop.host and c.port in loop.ports))
        and (c.ip == hostname if host and not host.is_loopback else ipaddress.ip_address(c.ip).is_private)
    ]
    if not track.ice_candidates:
        raise OSError("没有可用的本地媒体入口")
    track.host = track.ice_candidates[0].ip
    track.port = track.ice_candidates[0].port
    return str(answer), track.port


class _Packets(MediaStreamTrack):
    """向 aiortc 直接交付 H.264 包，RTP 分片和重传由传输库负责。"""

    kind = "video"

    def __init__(self, viewer: Viewer, allowed: Callable[[], bool], done: asyncio.Event) -> None:
        """同一控制授权同时限制协商和后续媒体发送。"""
        super().__init__()
        self.viewer, self.allowed, self.done = viewer, allowed, done
        self.sender: RTCRtpSender | None = None
        self.previous: Chunk | None = None
        self.sent = 0

    async def recv(self) -> "av.Packet[av.stream.Stream]":
        """只读本次订阅的短队列，失联和过期使整个对端连接结束。"""
        try:
            # 锁定版 aiortc 在上一包发送完毕后才请求下一帧。没有实际发送时钟就禁用映射。
            stamp = getattr(self.sender, "_RTCRtpSender__rtp_timestamp", None)
            sent = getattr(self.sender, "_RTCRtpSender__frames_sent", None)
            if type(sent) is int:
                if self.previous is not None and type(stamp) is int and sent == self.sent + 1:
                    self.viewer.clock.sent(self.previous.source, stamp, self.previous.received)
                self.sent = sent
            part = await self.viewer.next()
            if not self.allowed():
                raise PermissionError
            packet = av.Packet(part.data)
            packet.time_base, packet.pts, packet.dts = CLOCK, part.pts, part.pts
            self.previous = part
            return packet
        except OSError:
            self.done.set()
            raise MediaStreamError from None


async def _close_peer(peer: RTCPeerConnection) -> None:
    """等到 DTLS 和媒体套接字释放后再向上传播窗口关闭或关机取消。

    :param peer: 可能已由 aiortc 在 DTLS 断开时启动关闭的同一连接。
    :raises asyncio.CancelledError: 清理期间外层任务收到取消。
    """
    # aiortc 的并发 close 共享同一个 Future。取消任一直接等待者会使首次关闭无法写回完成状态。
    # 必须在首次让出事件循环前标记关闭，避免无可用候选时排队的 ICE 连接抢先进入握手。
    closing = asyncio.Task(peer.close(), loop=asyncio.get_running_loop(), eager_start=True)
    cancelled: asyncio.CancelledError | None = None
    while not closing.done():
        try:
            await asyncio.shield(closing)
        except asyncio.CancelledError as exc:
            # 关窗、撤权和服务停止可以先后取消同一任务。每次等待都要保护底层清理。
            cancelled = exc
    closing.result()
    if cancelled is not None:
        raise cancelled


async def publish(viewer: Viewer, sdp: str, hostname: str, allowed: Callable[[], bool],
                  respond: Callable[[str], Awaitable[None]]) -> None:
    """每个窗口独立协商，控制连接断开、撤权或超时都会关闭 DTLS 和媒体套接字。"""
    loop = asyncio.get_running_loop()
    started = loop.time()
    offer = _offer(sdp)
    peer = RTCPeerConnection(RTCConfiguration(iceServers=[]))
    ready, done = asyncio.Event(), asyncio.Event()

    @peer.on("iceconnectionstatechange")
    def ice_changed() -> None:
        """仅记录握手状态与相对时延，区分 ICE 不可达和后续 DTLS 失败。"""
        if peer.iceConnectionState in ("completed", "failed"):
            _LOG.info("WebRTC ICE state=%s elapsed_ms=%d", peer.iceConnectionState, (loop.time() - started) * 1000)

    @peer.on("connectionstatechange")
    def changed() -> None:
        """限制未完成握手的存活时间，断线后不保留旧授权的 RTP 通道。"""
        if peer.connectionState == "connected":
            ready.set()
        if peer.connectionState in ("failed", "closed"):
            ready.set()
            done.set()

    stage = "offer"
    port = 0
    try:
        async with asyncio.timeout(5):
            packets = _Packets(viewer, allowed, done)
            transceiver = peer.addTransceiver(packets, direction="sendonly")
            packets.sender = transceiver.sender
            codecs = [codec for codec in RTCRtpSender.getCapabilities("video").codecs
                      if codec.mimeType.lower() == "video/h264" and codec.parameters.get("packetization-mode") == "1"]
            transceiver.setCodecPreferences(codecs)
            await peer.setRemoteDescription(offer)
            stage = "candidate"
            await peer.setLocalDescription(await peer.createAnswer())
            if not allowed():
                raise PermissionError
            answer, port = _answer(peer.localDescription.sdp, hostname)
            stage = "answer"
            await respond(answer)
            stage = "connect"
            await ready.wait()
            if peer.connectionState != "connected":
                raise OSError("媒体协商未完成")
        stage = "media"
        _LOG.info("WebRTC 媒体已连接 port=%d elapsed_ms=%d", port, (loop.time() - started) * 1000)
        await done.wait()
    finally:
        # 仅保留本站 UDP 端口与阶段耗时，便于对照入站丢弃计数，不记录 SDP、对端地址或配对信息。
        if stage != "media" or peer.connectionState == "failed":
            _LOG.warning("WebRTC 协商结束 stage=%s port=%d ice=%s state=%s elapsed_ms=%d",
                         stage, port, peer.iceConnectionState, peer.connectionState, (loop.time() - started) * 1000)
        await _close_peer(peer)
