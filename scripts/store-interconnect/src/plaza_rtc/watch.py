"""P2-R0-M4 的独立单向合成视频试验。

双方通过已授权的控制通道交付协商描述。观看端只收一帧，发送端在控制层
明确放行后才创建内存色块。这里没有设备、文件、音频或外部媒体输入。
"""

import asyncio
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from fractions import Fraction

from aiortc import (
    MediaStreamError,
    RTCConfiguration,
    RTCPeerConnection,
    RTCRtpSender,
    RTCRtpTransceiver,
    RTCSessionDescription,
    VideoStreamTrack,
)
from av import VideoFrame

from .peer import IceEndpoint, _Route, observe_transport
from .policy import DirectError, check_destination, publish_sdp

_SIZE = (160, 90)  # 合成验收的唯一分辨率。


class _Swatch(VideoStreamTrack):
    """十帧每秒的单色测试源，最多运行十秒，授权或路径失效即永久停止。"""

    def __init__(self, verify: Callable[[], None]) -> None:
        """将本次观看的实时授权和路径校验绑定到每次产帧。

        :param verify: 失败时抛出受控异常的本地校验。
        """
        super().__init__()
        self.frames = 0
        self._verify = verify
        self._deadline = asyncio.get_running_loop().time() + 10

    async def recv(self) -> VideoFrame:
        """由 aiortc 发送器按需拉取并编码一个完全初始化的合成帧。"""
        await asyncio.sleep(0.1)
        if (
            self.readyState != "live"
            or asyncio.get_running_loop().time() >= self._deadline
        ):
            self.stop()
            raise MediaStreamError
        try:
            self._verify()
        except DirectError:
            self.stop()
            raise MediaStreamError from None
        frame = VideoFrame(*_SIZE, format="yuv420p")
        for plane, value in zip(frame.planes, (64 + self.frames, 90, 180), strict=True):
            plane.update(bytes([value]) * plane.buffer_size)
        frame.pts = self.frames * 9000
        frame.time_base = Fraction(1, 90000)
        self.frames += 1
        return frame


class WatchPeer(IceEndpoint):
    """一次观看使用一个独立连接。观看者单向接收，发布者需另行显式开流。"""

    def __init__(
        self,
        stun: str | None = None,
        lab: bool = False,
        *,
        authorize: Callable[[], None],
    ) -> None:
        """绑定受信配置及试验授权，不创建连接或视频源。

        :param stun: 本机配置的单个受信 STUN 服务。
        :param lab: 是否只使用隔离实验网卡。
        :param authorize: 实时核对观看授权的本机回调，拒绝时抛出异常。
        """
        super().__init__(stun, lab)
        self._authorize = authorize
        self._pc: RTCPeerConnection | None = None
        self._path: _Route | None = None
        self._source: _Swatch | None = None
        self._received = 0
        self._fingerprint = ""
        self._viewer = False
        self._busy = False
        self._closed = False

    @property
    def frames(self) -> int:
        """发布端统计实际产帧数，观看端统计通过验证的已解码帧数。"""
        return self._source.frames if self._source else self._received

    def _check_access(self) -> None:
        """拒绝关闭后继续操作，授权检查错误时只暴露失败阶段。"""
        if self._closed:
            raise DirectError("state")
        try:
            self._authorize()
        except (ValueError, OSError, RuntimeError, TypeError, LookupError):
            raise DirectError("authorization") from None

    @asynccontextmanager
    async def _bounded(self, stage: str) -> AsyncIterator[None]:
        """每轮只允许串行操作，超时、取消或失败立即清理。

        :param stage: 本机脱敏阶段名。
        :yield: 当前阶段的一次执行。
        """
        try:
            if self._busy:
                raise DirectError("state")
            self._busy = True
            self._check_access()
            async with asyncio.timeout(12):
                yield
            self._check_access()
        except BaseException as exc:
            await self.close()
            if isinstance(
                exc,
                (DirectError, asyncio.CancelledError, KeyboardInterrupt, SystemExit),
            ):
                raise
            raise DirectError(stage) from None
        finally:
            self._busy = False

    async def _negotiate(self, offer: str | None) -> str:
        """创建单个 H.264 收发器，协商时发布端不绑定任何轨道。

        :param offer: 观看者传入空值，发布者传入授权控制通道送达的提议。
        :return: 过滤并复核的独立视频描述。
        """
        if self._pc:
            raise DirectError("state")
        self._viewer = offer is None
        if offer is not None:
            self._fingerprint = check_destination(
                offer, self._own, offer=True, lab=self._lab, video=True
            )
        servers = await self._servers()
        self._check_access()
        self._pc = pc = RTCPeerConnection(RTCConfiguration(iceServers=servers))
        transceiver = pc.addTransceiver(
            "video", direction="recvonly" if self._viewer else "sendonly"
        )
        codec = next(
            item
            for item in RTCRtpSender.getCapabilities("video").codecs
            if item.mimeType == "video/H264"
            and item.parameters.get("profile-level-id") == "42e01f"
        )
        transceiver.setCodecPreferences([codec])
        if offer is not None:
            await pc.setRemoteDescription(RTCSessionDescription(offer, "offer"))
        description = await (pc.createOffer() if self._viewer else pc.createAnswer())
        await pc.setLocalDescription(description)
        gathered = pc.localDescription
        if not gathered:
            raise DirectError("no_candidate")
        return publish_sdp(gathered.sdp, offer=self._viewer, lab=self._lab, video=True)

    async def offer(self) -> str:
        """观看端生成一次性只收视频的提议。"""
        async with self._bounded("sdp"):
            return await self._negotiate(None)

    async def answer(self, sdp: str) -> str:
        """发布端生成只发视频的应答，保持零产帧。

        :param sdp: 已经控制通道验证的提议。
        """
        async with self._bounded("sdp"):
            if not sdp:
                raise DirectError("sdp")
            return await self._negotiate(sdp)

    async def accept(self, sdp: str) -> None:
        """仅在观看端接纳一次与提议匹配的应答。

        :param sdp: 已经控制通道验证的应答。
        """
        async with self._bounded("sdp"):
            if not self._pc or not self._viewer or self._fingerprint:
                raise DirectError("state")
            self._fingerprint = check_destination(
                sdp, self._own, offer=False, lab=self._lab, video=True
            )
            await self._pc.setRemoteDescription(RTCSessionDescription(sdp, "answer"))

    def _channel(self) -> RTCRtpTransceiver:
        """只允许当前角色的单个视频通道，复核真实证书并锁定完整端点。"""
        self._check_access()
        if not self._pc or self._pc.connectionState != "connected" or self._pc.sctp:
            raise DirectError("state")
        channels = self._pc.getTransceivers()
        if len(channels) != 1:
            raise DirectError("sdp")
        channel = channels[0]
        direction = "recvonly" if self._viewer else "sendonly"
        if channel.kind != "video" or channel.currentDirection != direction:
            raise DirectError("sdp")
        path = observe_transport(
            channel.sender.transport, self._fingerprint, self._lab, self._own
        )
        if self._path and path != self._path:
            raise DirectError("path")
        self._path = path
        return channel

    async def ready(self) -> str:
        """等待连接，返回已核实的脱敏实际路径，保持发布端无轨道。"""
        async with self._bounded("ice"):
            if not self._pc or not self._fingerprint or self._path:
                raise DirectError("state")
            while self._pc.connectionState != "connected":
                if self._pc.connectionState in ("failed", "closed"):
                    if self._pc.iceConnectionState in ("connected", "completed"):
                        raise DirectError("dtls")
                    raise DirectError("ice")
                await asyncio.sleep(0.05)
                self._check_access()
            self._channel()
            if not self._path:
                raise DirectError("path")
            return self._path.label

    def _verify_source(self) -> None:
        """每帧再次检查发送者的授权及原始路径。"""
        self._channel()

    async def start(self) -> None:
        """发布者收到控制层的明确观看请求后才接入一次性合成源。"""
        async with self._bounded("watch"):
            if self._viewer or not self._path or self._source:
                raise DirectError("state")
            channel = self._channel()
            self._source = _Swatch(self._verify_source)
            channel.sender.replaceTrack(self._source)

    async def first_frame(self) -> None:
        """观看者仅验收一个实际解码的合成帧，不交付或保存图像。"""
        async with self._bounded("watch"):
            if not self._viewer or not self._path or self._received:
                raise DirectError("state")
            track = self._channel().receiver.track
            if not track:
                raise DirectError("watch")
            # 无首帧或对端失联时也要复核授权，避免等满整轮超时才处理撤销。
            while True:
                try:
                    async with asyncio.timeout(0.25):
                        frame = await track.recv()
                    break
                except TimeoutError:
                    self._channel()
            self._channel()
            if (
                not isinstance(frame, VideoFrame)
                or (frame.width, frame.height) != _SIZE
            ):
                raise DirectError("watch")
            self._received += 1

    async def close(self) -> None:
        """幂等停止合成源并关闭整个媒体连接，不能重新激活。"""
        self._closed = True
        if self._source:
            self._source.stop()
        if self._pc:
            await self._pc.close()
