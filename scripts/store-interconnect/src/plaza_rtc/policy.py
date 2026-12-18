"""P2-R0 独立协商的数据与视频通道策略。只接受当前试验产生的单段原生 SDP。

协议入口先验收签名和授权，本模块在连接层处理 SDP 以前限制媒体、UDP 目标和指纹。
实验例外仅配合独立网络命名空间使用，不从对方信令读取配置或服务器地址。
"""

import re
from ipaddress import IPv6Address, ip_address, ip_network

from aioice.ice import validate_password, validate_username
from aiortc import RTCIceCandidate
from aiortc.sdp import SessionDescription

LAB_HOST = "192.0.2.15"
# 固定 aiortc 版本的单个 H.264 负载。当前合成试验不协商重传流或其他编码。
_H264 = {
    "a=rtcp:9 IN IP4 0.0.0.0",
    "a=rtcp-mux",
    "a=rtpmap:101 H264/90000",
    "a=rtcp-fb:101 nack",
    "a=rtcp-fb:101 nack pli",
    "a=rtcp-fb:101 goog-remb",
    "a=fmtp:101 level-asymmetry-allowed=1;packetization-mode=1;profile-level-id=42e01f",
}


class DirectError(RuntimeError):
    """对外只标识失败阶段，避免异常回显原始信令和端点地址。"""

    def __init__(self, stage: str) -> None:
        """记录固定的本机阶段名称。

        :param stage: 失败所属阶段。
        """
        self.stage = stage
        super().__init__(stage)


def allowed(host: str, port: int, lab: bool) -> bool:
    """同时约束发布候选、接收候选、受信 STUN 和底层实际目标。

    :param host: IP 字面量。
    :param port: UDP 目标端口。
    :param lab: 是否启用独立文档网段。
    """
    if not 1024 <= port <= 65535:
        return False
    if lab:
        return host == LAB_HOST
    try:
        address = ip_address(host)
    except ValueError:
        return False
    if (
        not address.is_global
        or address.is_multicast
        or address.is_reserved
        or str(address) == "168.63.129.16"
    ):
        return False
    if isinstance(address, IPv6Address):
        # 拒绝映射地址、链路作用域以及内嵌其他协议地址的过渡段。
        return (
            not address.scope_id
            and address in ip_network("2000::/3")
            and address.sixtofour is None
            and address.teredo is None
        )
    return True


def _candidate(candidate: RTCIceCandidate, lab: bool) -> bool:
    """限制公告候选类型，运行时由 ICE 验证生成的 prflx 不进入公告。

    :param candidate: SDP 中的一条候选。
    :param lab: 仅供独立测试网卡。
    """
    return (
        candidate.type in ("host", "srflx")
        and candidate.component == 1
        and candidate.protocol.lower() == "udp"
        and candidate.tcpType is None
        and 0 < candidate.priority <= 2**31 - 1
        and re.fullmatch("[A-Za-z0-9+/]{1,32}", candidate.foundation) is not None
        and allowed(candidate.ip, candidate.port, lab)
    )


def _parse(sdp: str, *, video: bool, gathered: bool = False) -> SessionDescription:
    """解析单路通道，限制输入大小、媒体行、ICE 凭据及候选数量。

    :param sdp: 完整会话描述。
    :param video: 仅当本机显式进行合成观看试验时为真。
    :param gathered: 本机未清理的原始候选中可能包含大量虚拟网卡地址。
    """
    if not isinstance(sdp, str) or not 0 < len(sdp) <= 65536 or not sdp.isascii():
        raise DirectError("sdp")
    lines = sdp.splitlines()
    if (
        len(lines) > (256 if gathered else 40)
        or any(not line.isprintable() or len(line) > 512 for line in lines)
        or sum(line.startswith("m=") for line in lines) != 1
        or (
            not gathered and sum(line.startswith("a=candidate:") for line in lines) > 16
        )
    ):
        raise DirectError("sdp")
    try:
        description = SessionDescription.parse(sdp)
        (media,) = description.media
        if video:
            if (
                media.kind != "video"
                or media.profile != "UDP/TLS/RTP/SAVPF"
                or media.fmt != [101]
                or len(media.rtp.codecs) != 1
            ):
                raise DirectError("sdp")
        elif (
            media.kind != "application"
            or media.profile != "UDP/DTLS/SCTP"
            or media.fmt != ["webrtc-datachannel"]
            or media.sctp_port != 5000
            or not media.sctpCapabilities
            or not 256 <= media.sctpCapabilities.maxMessageSize <= 262144
        ):
            raise DirectError("sdp")
        if (
            not media.dtls
            or not media.ice
            or media.ice.iceLite
            or not media.ice.usernameFragment
            or not media.ice.password
            or not media.ice_candidates_complete
        ):
            raise DirectError("sdp")
        validate_username(media.ice.usernameFragment)
        validate_password(media.ice.password)
        return description
    except (
        ValueError,
        IndexError,
        KeyError,
        AssertionError,
        TypeError,
        AttributeError,
        StopIteration,
        OverflowError,
    ):
        raise DirectError("sdp") from None


def _validate(
    sdp: str, *, offer: bool, lab: bool, local: set[str] | None, video: bool = False
) -> str:
    """严格限定本轮协商的固定描述格式，拒绝重复、不明确或可触发额外联网的字段。

    :param sdp: 调用方已验证来源的完整 SDP。
    :param offer: 此时应当接收提议还是应答。
    :param lab: 只准使用独立实验地址。
    :param local: 接收时还要排除本站使用的真实公网接口，发布时可不提供。
    :param video: 仅接受单向合成视频，不允许夹带数据通道。
    :return: 小写十六进制 SHA-256 证书指纹。
    """
    parsed = _parse(sdp, video=video)
    media = parsed.media[0]
    if (
        not re.fullmatch(
            r"- [0-9]{1,20} [0-9]{1,20} IN IP4 0\.0\.0\.0", parsed.origin or ""
        )
        or parsed.name != "-"
        or parsed.time != "0 0"
        or parsed.host is not None
        or len(parsed.group) != 1
        or len(parsed.msid_semantic) != 1
        or not media.dtls
        or media.dtls.role != ("auto" if offer else "client")
        or media.rtp.muxId != "0"
        or len(media.dtls.fingerprints) != 1
        or not media.ice_candidates
    ):
        raise DirectError("sdp")
    first = media.ice_candidates[0]
    if media.host != first.ip or media.port != first.port:
        raise DirectError("sdp")
    endpoints: set[tuple[str, int]] = set()
    for candidate in media.ice_candidates:
        if (
            not _candidate(candidate, lab)
            or candidate.relatedAddress is not None
            or candidate.relatedPort is not None
        ):
            raise DirectError("sdp")
        address = str(ip_address(candidate.ip))
        endpoint = (address, candidate.port)
        if endpoint in endpoints or (
            not lab and local is not None and address in local
        ):
            raise DirectError("sdp")
        endpoints.add(endpoint)
    # aiortc 会忽略部分未知字段。拒绝输入和重建文本不一致或附加的已知扩展。
    required = {"a=group:BUNDLE 0", "a=msid-semantic:WMS *", "a=end-of-candidates"}
    if video:
        required |= _H264
        required.add("a=recvonly" if offer else "a=sendonly")
    lines = sdp.splitlines()
    if (
        str(parsed) != sdp
        or any(lines.count(line) != 1 for line in required)
        or any(
            line.startswith("a=")
            and line not in required
            and (video or not line.startswith(("a=sctp-port:", "a=max-message-size:")))
            and not line.startswith(
                (
                    "a=mid:",
                    "a=candidate:",
                    "a=ice-ufrag:",
                    "a=ice-pwd:",
                    "a=fingerprint:",
                    "a=setup:",
                )
            )
            for line in lines
        )
    ):
        raise DirectError("sdp")
    fingerprint = media.dtls.fingerprints[0]
    if fingerprint.algorithm != "sha-256" or not re.fullmatch(
        r"(?:[0-9a-fA-F]{2}:){31}[0-9a-fA-F]{2}", fingerprint.value
    ):
        raise DirectError("sdp")
    return fingerprint.value.replace(":", "").lower()


def validate_sdp(sdp: str, *, offer: bool, lab: bool = False) -> str:
    """核对本轮限制和证书，供外部信令层将指纹绑定到协商摘要。

    :param sdp: 完整且已验签的描述。
    :param offer: 是否为提议。
    :param lab: 仅供隔离测试网卡使用。
    :return: 小写十六进制 SHA-256 指纹。
    """
    return _validate(sdp, offer=offer, lab=lab, local=None)


def publish_sdp(sdp: str, *, offer: bool, lab: bool, video: bool = False) -> str:
    """清除内网地址和关联地址，仅发布允许的候选及协商选定的 SHA-256 指纹。

    :param sdp: 本机收集完成的原始描述。
    :param offer: 是否由提议端发布。
    :param lab: 只准使用独立实验地址。
    :param video: 显式发布独立单向合成视频描述。
    """
    parsed = _parse(sdp, gathered=True, video=video)
    media = parsed.media[0]
    if video:
        # 单个负载类型足以让接收端分流，无需发布流标识、同步源和头扩展。
        media.msid = None
        media.ssrc.clear()
        media.extmap.clear()
    # 无 NAT 时同一个端口可能同时出现在主机候选和反射候选中。
    candidates: dict[tuple[str, int], RTCIceCandidate] = {}
    for item in media.ice_candidates:
        if _candidate(item, lab):
            candidates.setdefault((str(ip_address(item.ip)), item.port), item)
    media.ice_candidates = list(candidates.values())
    if not media.ice_candidates:
        raise DirectError("no_candidate")
    for candidate in media.ice_candidates:
        candidate.relatedAddress = candidate.relatedPort = None
    media.host = media.ice_candidates[0].ip
    media.port = media.ice_candidates[0].port
    if media.dtls:
        media.dtls.fingerprints = [
            f for f in media.dtls.fingerprints if f.algorithm == "sha-256"
        ]
    result = str(parsed)
    _validate(result, offer=offer, lab=lab, local=None, video=video)
    return result


def check_destination(
    sdp: str, local: set[str], *, offer: bool, lab: bool, video: bool = False
) -> str:
    """在建连前额外阻止对端把 ICE 引向本站的真实公网接口。

    :param sdp: 对端的已认证描述。
    :param local: 本机地址集合。
    :param offer: 是否接收提议。
    :param lab: 只准使用独立实验地址。
    :param video: 本机是否要求独立单向合成视频。
    """
    return _validate(sdp, offer=offer, lab=lab, local=local, video=video)
