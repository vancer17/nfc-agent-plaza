"""M4 独立合成画面。只验证按需协商和释放，不能访问门店视频源或申请续租。"""

import asyncio
import secrets
import time
from hashlib import sha256

from plaza_rtc import DirectError, WatchPeer

from .checks import report
from .control import ControlSession, require
from .enrollment import canonical


class Viewing:
    """每次观看独立创建媒体连接，双方复核同一份协商材料后才允许产生合成帧。"""

    def __init__(self, session: ControlSession, stun: str | None) -> None:
        """空闲时不创建 PeerConnection 或视频源。

        :param session: 双端已经显式选择试验的控制会话。
        :param stun: 已在本机选定的 STUN。
        """
        self._session = session
        self._stun = stun
        self._media: WatchPeer | None = None
        self._until = 0.0
        self._path = ""
        self._first = 0

    def _check(self) -> None:
        """每次协商和每个合成帧均受本地短时申请和现有授权约束。"""
        self._session.peer.check_control()
        if time.monotonic() >= self._until:
            raise DirectError("expired")

    def _create(self) -> WatchPeer:
        """单次申请最多十五秒，不提供后台自动续租。"""
        if self._media:
            raise DirectError("watch")
        self._until = time.monotonic() + 15
        self._media = WatchPeer(self._stun, authorize=self._check)
        return self._media

    def _proof(self, viewer: str, offer: str, answer: str) -> dict[str, object]:
        """将本轮观看请求和双端完整描述绑定到已验证的控制会话。

        :param viewer: 单次观看随机数。
        :param offer: 观看侧描述。
        :param answer: 来源侧描述。
        """
        transcript = canonical(
            ["synthetic-h264-v1", self._session.binding, viewer, offer, answer]
        )
        return {"proof": sha256(transcript).hexdigest()}

    async def view(self, *, interrupt: bool) -> None:
        """只在明确请求时接收一路，验收首帧后关闭或保持到撤权试验。

        :param interrupt: 是否要在播放期间测试本地撤权。
        """
        start = time.monotonic()
        media = self._create()
        viewer = secrets.token_hex(16)
        offer = await media.offer()
        response = await self._session.request(
            "video.open", {"viewer": viewer, "offer": offer}
        )
        answer = response.get("answer")
        if not isinstance(answer, str):
            raise DirectError("arguments")
        proof = self._proof(viewer, offer, answer)
        require(response, {"answer": answer, **proof})
        await media.accept(answer)
        self._path = await media.ready()
        require(await self._session.request("video.start", proof), proof)
        await media.first_frame()
        self._first = round((time.monotonic() - start) * 1000)
        if not interrupt:
            require(await self._session.request("video.close", proof), proof)
            await media.close()

    async def serve(self, *, interrupt: bool) -> None:
        """验证短时请求和媒体路径，仅在对方确认完整描述后开始产帧。

        :param interrupt: 是否在首帧后交由本机撤权步骤关闭。
        """
        session = self._session
        request = await session.receive("video.open")
        viewer = request.body.get("viewer")
        offer = request.body.get("offer")
        if (
            not isinstance(viewer, str)
            or not isinstance(offer, str)
            or len(viewer) != 32
            or any(c not in "0123456789abcdef" for c in viewer)
        ):
            raise DirectError("arguments")
        require(request.body, {"viewer": viewer, "offer": offer})
        media = self._create()
        self._until = min(
            self._until, time.monotonic() + request.until / 1000 - time.time()
        )
        answer = await media.answer(offer)
        proof = self._proof(viewer, offer, answer)
        session.send("video.open", {"answer": answer, **proof}, response=request)
        self._path = await media.ready()
        begin = await session.receive("video.start")
        require(begin.body, proof)
        if media.frames:
            raise DirectError("idle_video")
        await media.start()
        session.send("video.start", proof, response=begin)
        if not interrupt:
            end = await session.receive("video.close")
            require(end.body, proof)
            await media.close()
            session.send("video.close", proof, response=end)

    async def close(self) -> None:
        """失败、撤权和正常退出均关闭整个独立媒体连接。"""
        if self._media:
            await self._media.close()

    async def verify_stopped(self) -> None:
        """核对产帧计数在关闭后不增长，观看端须有实际解码帧。"""
        media = self._media
        if not media:
            raise DirectError("watch")
        frames = media.frames
        await asyncio.sleep(0.16)
        idle_frames = media.frames - frames
        if not frames or idle_frames:
            raise DirectError("idle_video")
        report(
            "control_watch",
            side="B" if self._session.requester else "A",
            frames=frames,
            idle_frames=idle_frames,
            path=self._path,
            stopped=True,
            **({"first_frame_ms": self._first} if self._session.requester else {}),
        )
