"""WebRTC 数据通道。共享纯传输与路径复核，不依赖邮件或 MQTT 库。

M3 在双向 READY、ACK 之前不接受合成问答。已固定版本的 aiortc 纯数据通道
无法通过公开统计接口读取所选候选对，私有路径观测集中在 observe_transport 并默认拒绝。
"""

import asyncio
import json
import re
import secrets
import socket
from collections import Counter
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from dataclasses import dataclass
from ipaddress import ip_address

from aioice.ice import get_host_addresses
from aiortc import (
    RTCConfiguration,
    RTCDataChannel,
    RTCDtlsTransport,
    RTCIceServer,
    RTCPeerConnection,
    RTCSessionDescription,
)
from aiortc.sdp import SessionDescription
from cryptography.hazmat.primitives.hashes import SHA256

from .policy import (
    LAB_HOST,
    DirectError,
    allowed,
    check_destination,
    publish_sdp,
)

_REQUEST = json.dumps({"jsonrpc": "2.0", "id": "1", "method": "getSampleCount"})
_RESPONSE = json.dumps({"jsonrpc": "2.0", "id": "1", "result": 12})


@dataclass(frozen=True, repr=False)
class _Route:
    """仅在内存比对真实端点，报告只保留地址族和候选类型。"""

    local: tuple[str, int]
    remote: tuple[str, int]
    types: str

    @property
    def label(self) -> str:
        """返回可记录的脱敏路径。"""
        return f"v{ip_address(self.remote[0]).version}:{self.types}"


def observe_transport(
    transport: RTCDtlsTransport, fingerprint: str, lab: bool, own: set[str]
) -> _Route:
    """校验 DTLS 真正收到的证书和 aioice 正在使用的唯一候选对。

    :param transport: 本轮活跃的 DTLS 传输。
    :param fingerprint: 已验证的远端描述中的 SHA-256 指纹。
    :param lab: 仅供独立文档网段。
    :param own: 本机所有已知地址。
    """
    try:
        if transport.state != "connected" or not transport._ssl:
            raise DirectError("dtls")
        cert = transport._ssl.get_peer_certificate(as_cryptography=True)
        if not cert or cert.fingerprint(SHA256()).hex() != fingerprint:
            raise DirectError("dtls")
        stats = transport.transport._connection.get_statistics()
        (pair,) = [p for p in stats if p.selected]
        if not pair.nominated or pair.state != "succeeded":
            raise DirectError("path")
        local, remote = pair.local_candidate, pair.remote_candidate
        for candidate in (local, remote):
            if (
                candidate.component != 1
                or candidate.type not in ("host", "srflx", "prflx")
                or candidate.transport.lower() != "udp"
                or candidate.host != candidate._network_host
            ):
                raise DirectError("path")
        if (
            not allowed(remote.host, remote.port, lab)
            or (not lab and str(ip_address(remote.host)) in own)
            or ip_address(local.host).version != ip_address(remote.host).version
        ):
            raise DirectError("path")
        return _Route(
            (local.host, local.port),
            (remote.host, remote.port),
            f"{local.type}-{remote.type}",
        )
    except (AttributeError, IndexError, TypeError, ValueError):
        raise DirectError("path") from None


class IceEndpoint:
    """数据和媒体协商共用同一受信网卡、STUN 配置及解析约束。"""

    def __init__(self, stun: str | None = None, lab: bool = False) -> None:
        """每个实例限制为单轮协商，明确禁止默认 ICE 服务。

        :param stun: 本地受信配置中的单个 STUN 地址。
        :param lab: 是否限定为独立的测试地址。
        """
        self._own = {
            str(ip_address(host))
            for host in get_host_addresses(use_ipv4=True, use_ipv6=True)
        }
        if lab and self._own != {LAB_HOST}:
            raise DirectError("lab")
        self._lab = lab
        self._stun: tuple[str, int] | None = None
        if stun is not None:
            match = re.fullmatch(r"stun:([A-Za-z0-9.-]{1,253})(?::([0-9]{1,5}))?", stun)
            if lab or not match or not 1024 <= int(match[2] or "3478") <= 65535:
                raise DirectError("stun_dns")
            self._stun = match[1], int(match[2] or "3478")

    async def _servers(self) -> list[RTCIceServer]:
        """固定受信服务的一次 IPv4 解析结果，合成地址和内网地址均不得使用。"""
        if not self._stun:
            return []
        host, port = self._stun
        try:
            records = await asyncio.get_running_loop().getaddrinfo(
                host, port, family=socket.AF_INET, type=socket.SOCK_DGRAM
            )
        except (OSError, UnicodeError):
            raise DirectError("stun_dns") from None
        addresses = [str(record[4][0]) for record in records]
        if not addresses or any(
            not allowed(ip, port, False) or ip in self._own for ip in addresses
        ):
            raise DirectError("stun_dns")
        return [RTCIceServer(urls=f"stun:{addresses[0]}:{port}")]


class _Peer(IceEndpoint):
    """邮件基线与直连实验共用同一组 ICE、DTLS、SCTP 约束。"""

    _inbound_limit = 1
    _queue_size = 4

    def __init__(self, stun: str | None = None, lab: bool = False) -> None:
        """在已核验的本地端点上构造独立通道状态。

        :param stun: 本机批准的 STUN 服务。
        :param lab: 是否限定为隔离测试网卡。
        """
        super().__init__(stun, lab)
        self._pc: RTCPeerConnection | None = None
        self._channel: RTCDataChannel
        self._opened = asyncio.Event()
        self._closed = asyncio.Event()
        self._messages: asyncio.Queue[str | None] = asyncio.Queue(
            maxsize=self._queue_size
        )
        self._received = 0
        self._initiator = False
        self._fingerprint = ""
        self._path: _Route | None = None
        self._failed = False
        self._dtls_started = False
        self._candidates: Counter[tuple[str, int]] = Counter()

    async def _start(self) -> RTCPeerConnection:
        """创建仅支持协商编号 0 的数据通道。"""
        if self._pc is not None or self._closed.is_set():
            raise DirectError("state")
        self._pc = RTCPeerConnection(RTCConfiguration(iceServers=await self._servers()))
        self._channel = self._pc.createDataChannel("jsonrpc", negotiated=True, id=0)
        self._channel.on("open", self._opened.set)
        self._channel.on("message", self._receive)
        self._channel.on("close", self._finish)
        self._pc.on("connectionstatechange", self._changed)
        self._pc.on("iceconnectionstatechange", self._changed)
        self._pc.on("datachannel", self._reject_extra)
        return self._pc

    def _reject_extra(self, channel: RTCDataChannel) -> None:
        """拒绝对方在本轮数据通道之外创建新通道。

        :param channel: 意外出现的远端通道。
        """
        channel.close()
        self._failed = True
        self._finish()

    def _finish(self) -> None:
        """关闭时唤醒所有等候中的操作。"""
        self._closed.set()
        self._opened.set()
        if not self._messages.full():
            self._messages.put_nowait(None)

    def _changed(self) -> None:
        """区分 ICE 尚未完成与 DTLS 协商失败，防止等待超时掩盖根因。"""
        if self._pc:
            if self._pc.iceConnectionState in ("connected", "completed"):
                self._dtls_started = True
            if self._pc.connectionState in ("failed", "closed"):
                self._finish()

    def _receive(self, value: str | bytes) -> None:
        """仅缓存少量按序抵达的短文本。

        :param value: 远端经 SCTP 送达的消息。
        """
        self._received += 1
        if (
            not isinstance(value, str)
            or len(value) > 256
            or not value.isascii()
            or self._received > self._inbound_limit
            or self._messages.full()
            or self._closed.is_set()
        ):
            self._failed = True
            self._finish()
        else:
            self._messages.put_nowait(value)

    def _ensure(self) -> _Route:
        """在首次建连及每次收发时比较完整路径，不接受同类型端点被替换。"""
        if (
            self._failed
            or self._closed.is_set()
            or not self._pc
            or self._channel.readyState != "open"
        ):
            raise DirectError("dtls" if self._dtls_started else "ice")
        if not self._pc.sctp:
            raise DirectError("dtls")
        observed = observe_transport(
            self._pc.sctp.transport, self._fingerprint, self._lab, self._own
        )
        if self._path and observed != self._path:
            raise DirectError("path")
        self._path = observed
        return observed

    def _send(self, value: str) -> None:
        """通过已验证的路径发送一条内部构造的消息。

        :param value: 当前阶段的完整文本。
        """
        self._ensure()
        self._channel.send(value)

    async def _read(self) -> str:
        """仅在原始路径依然有效时交付一条消息。"""
        value = await self._messages.get()
        self._ensure()
        if not value:
            raise DirectError("path")
        return value

    @asynccontextmanager
    async def _bounded(self, stage: str) -> AsyncIterator[None]:
        """每个阶段都设置时限，取消、超时或失败后释放全部传输资源。

        :param stage: 该阶段的脱敏失败类型。
        :yield: 单阶段执行范围。
        """
        try:
            async with asyncio.timeout(12):
                yield
        except BaseException as exc:
            if stage == "ice" and self._dtls_started:
                stage = "ready" if self._opened.is_set() else "dtls"
            await self.close()
            if isinstance(
                exc,
                (DirectError, asyncio.CancelledError, KeyboardInterrupt, SystemExit),
            ):
                raise
            raise DirectError(stage) from None

    async def _publish(self, pc: RTCPeerConnection) -> str:
        """一次性发布收集完整且过滤完毕的描述。

        :param pc: 正在协商的本地连接。
        """
        description = await (pc.createOffer() if self._initiator else pc.createAnswer())
        await pc.setLocalDescription(description)
        gathered = pc.localDescription
        if not gathered:
            raise DirectError("no_candidate")
        sdp = publish_sdp(gathered.sdp, offer=self._initiator, lab=self._lab)
        self._candidates = Counter(
            (item.type, ip_address(item.ip).version)
            for item in SessionDescription.parse(sdp).media[0].ice_candidates
        )
        return sdp

    async def offer(self) -> str:
        """发起全新协商并返回合规提议。"""
        async with self._bounded("sdp"):
            pc = await self._start()
            self._initiator = True
            return await self._publish(pc)

    async def answer(self, sdp: str) -> str:
        """验证远端提议后生成应答。

        :param sdp: 来自已授权端的完整提议。
        """
        async with self._bounded("sdp"):
            self._fingerprint = check_destination(
                sdp, self._own, offer=True, lab=self._lab
            )
            pc = await self._start()
            await pc.setRemoteDescription(RTCSessionDescription(sdp, "offer"))
            return await self._publish(pc)

    async def accept(self, sdp: str) -> None:
        """将发起方连接绑定本轮唯一的远端应答。

        :param sdp: 已通过信令层验证的完整应答。
        """
        async with self._bounded("sdp"):
            if not self._pc or not self._initiator or self._fingerprint:
                raise DirectError("state")
            self._fingerprint = check_destination(
                sdp, self._own, offer=False, lab=self._lab
            )
            await self._pc.setRemoteDescription(RTCSessionDescription(sdp, "answer"))

    async def _sample(self, requester: bool) -> _Route:
        """只允许一次固定 JSON-RPC 请求和对应的合成结果，收到后由请求端关闭。

        :param requester: 本端是否是有权发起请求的接收方。
        """
        path = self._ensure()
        if requester:
            self._send(_REQUEST)
        if await self._read() != (_RESPONSE if requester else _REQUEST):
            raise DirectError("sample")
        if requester:
            self._channel.close()
        else:
            self._send(_RESPONSE)
        await self._closed.wait()
        if self._failed:
            raise DirectError("sample")
        return path

    async def close(self) -> None:
        """释放本轮 ICE、DTLS 及 SCTP，可由上层重复清理。"""
        self._finish()
        if self._pc:
            await self._pc.close()


class _VerifiedPeer(_Peer):
    """使用双方已核实的协商摘要，完成同一套 READY 和 ACK 核验。"""

    _inbound_limit = 2  # 各接收一条 READY 和 ACK。

    def __init__(
        self,
        stun: str | None = None,
        lab: bool = False,
        *,
        authorize: Callable[[], None] | None = None,
    ) -> None:
        """绑定单次协商，握手确认后由具体通道限制允许的操作。

        :param stun: 受信配置中的单个 STUN 服务。
        :param lab: 只准使用独立实验网卡。
        :param authorize: 每次外发和确认完成时同步核实本机授权，拒绝时抛出异常。
        """
        super().__init__(stun, lab)
        self._authorize = authorize
        self._started = False
        self._ready = False

    @property
    def candidates(self) -> str:
        """从实际可发布的本机描述统计候选，不输出地址、端口或凭据。"""
        return ",".join(
            f"{kind}{version}={self._candidates[kind, version]}"
            for kind, version in (("host", 4), ("host", 6), ("srflx", 4))
        )

    def _check_access(self) -> None:
        """本机账本不可读、关系失效或授权检查失败时，阻止交付并隐藏内部错误。"""
        if self._authorize is not None:
            try:
                self._authorize()
            except (ValueError, OSError, RuntimeError, TypeError, LookupError):
                raise DirectError("authorization") from None

    def _send(self, value: str) -> None:
        """在前一个等待点之后重新核实授权，包含等待请求后才会发出的回复。

        :param value: 本轮即将外发的完整短消息。
        """
        self._check_access()
        super()._send(value)

    async def ready(self, binding: str) -> str:
        """等待直连成立，双方挑战和应答均绑定本轮授权与协商摘要。

        :param binding: 两端独立计算的 SHA-256 协商摘要，固定为小写十六进制。
        :return: 已核实的候选类型及地址族。
        """
        async with self._bounded("ice"):
            if (
                self._started
                or not self._fingerprint
                or not isinstance(binding, str)
                or not re.fullmatch("[a-f0-9]{64}", binding)
            ):
                raise DirectError("ready")
            self._started = True
            await self._opened.wait()
            path = self._ensure()
            role = int(self._initiator)
            remote = 1 - role
            challenge = secrets.token_hex(16)
            self._send(f"READY {role} {binding} {challenge}")
            incoming = await self._read()
            match = re.fullmatch(f"READY {remote} {binding} ([a-f0-9]{{32}})", incoming)
            if not match or match[1] == challenge:
                raise DirectError("ready")
            self._send(f"ACK {role} {binding} {match[1]} {challenge}")
            if await self._read() != f"ACK {remote} {binding} {challenge} {match[1]}":
                raise DirectError("ready")
            self._check_access()
            self._ready = True
            return path.label


class DirectPeer(_VerifiedPeer):
    """M3 一次性受限通道，只允许一条合成请求或应答。"""

    _inbound_limit = 3

    async def sample(self, requester: bool) -> str:
        """交换固定问答，任何端都不能跳过确认或使用此通道发送第二次请求。

        :param requester: 接收授权的一端为真，与提议先后顺序无关。
        :return: 本端观测的脱敏路径。
        """
        async with self._bounded("sample"):
            if not self._ready or type(requester) is not bool:
                raise DirectError("sample")
            self._ready = False
            path = await self._sample(requester)
            self._check_access()
            return path.label


class Peer(_Peer):
    """邮箱基线使用的单次手工信令接口。该路径只在旧试验脚本内调用。"""

    def __init__(self, stun: str | None = None, lab: bool = False) -> None:
        """沿用既有邮箱实验对参数错误的异常约定。

        :param stun: 受信 STUN 配置。
        :param lab: 是否启用独立测试环境。
        """
        try:
            super().__init__(stun, lab)
        except DirectError:
            raise ValueError("直连配置错误") from None

    @asynccontextmanager
    async def _bounded(self, stage: str) -> AsyncIterator[None]:
        """保留原手工线路检查和邮箱试验的失败分类。

        :param stage: 当前传输步骤。
        :yield: 单个协商或连接阶段。
        """
        try:
            async with super()._bounded(stage):
                yield
        except DirectError as exc:
            if exc.stage in ("sdp", "stun_dns"):
                raise ValueError("协商配置或输入无效") from None
            if exc.stage == "state":
                raise
            raise ConnectionError("无法建立直连") from None

    async def probe_stun(self) -> int:
        """仅统计反射候选，不向远端发送任何协商描述。"""
        if not self._stun:
            raise ValueError("需指定 STUN 服务")
        try:
            await self.offer()
            return self._candidates["srflx", 4]
        finally:
            await self.close()

    async def check(self) -> str:
        """维持原邮件实验的单轮比对流程，只返回候选类型。"""
        async with self._bounded("ice"):
            if not self._pc:
                raise DirectError("state")
            await self._opened.wait()
            return (await self._sample(self._initiator)).types.replace("-", "->")
