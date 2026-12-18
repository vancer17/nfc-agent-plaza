"""M4 单关系验收。只提供固定合成查询和双方主动启用的有限次数合成观看。"""

import asyncio
import time
from dataclasses import dataclass

from plaza_rtc import ControlPeer, DirectError

from .checks import report
from .control import ControlSession, require
from .control_watch import Viewing
from .negotiation import Negotiation
from .pairing import Pairing
from .relations import SKEW


@dataclass(frozen=True)
class Trial:
    """本端启动前已选择的试验。对端不能改变次数、撤权或观看开关。"""

    queries: int
    hold: int
    views: int
    revoke: bool
    stun: str | None

    def options(self) -> dict[str, object]:
        """传给对方做相等性核对，不传递任何本机地址和凭据。"""
        return {
            "queries": self.queries,
            "hold": self.hold,
            "views": self.views,
            "revoke": self.revoke,
        }


async def query_sample(session: ControlSession, seq: int) -> None:
    """仅允许读取刚结束的一个五分钟合成进店计数桶。

    :param session: 本次复用的活动控制会话。
    :param seq: 本端试验查询序号。
    """
    if session.requester:
        start = time.monotonic_ns()
        end = int(time.time()) // 300 * 300
        result = await session.request(
            session.action, {"end": end, "metric": "entries"}
        )
        require(result, {"end": end, "sample": 12})
        report(
            "control_query",
            side="B",
            seq=seq,
            sample=12,
            latency_us=(time.monotonic_ns() - start) // 1000,
        )
        return
    request = await session.receive(session.action)
    end_value = request.body.get("end")
    now = int(time.time())
    if (
        type(end_value) is not int
        or end_value % 300
        or not now - 300 - SKEW - 3 <= end_value <= now + SKEW
    ):
        raise DirectError("arguments")
    require(request.body, {"end": end_value, "metric": "entries"})
    session.peer.check_control()
    request.check_time()
    session.send(session.action, {"end": end_value, "sample": 12}, response=request)


async def _revoke(
    node: Pairing, exchange: Negotiation, peer: ControlPeer, viewing: Viewing
) -> None:
    """仅来源端修改临时配对账本，验证旧会话被拒并关闭活动连接。

    :param node: 隔离试验节点。
    :param exchange: 待撤销的单个试验关系。
    :param peer: 当前已认证通道。
    :param viewing: 可能正在产帧的合成媒体连接。
    """
    start = time.monotonic()
    node.revoke(exchange.tag)
    try:
        peer.check_control()
    except DirectError as exc:
        if exc.stage != "authorization":
            raise
    else:
        raise DirectError("revocation")
    await viewing.close()
    await peer.close()
    elapsed = round((time.monotonic() - start) * 1000)
    try:
        node.active(exchange.tag)
    except ValueError:
        report("control_revoked", side="A", denied=1, revoke_ms=elapsed, stopped=True)
    else:
        raise DirectError("revocation")
    if elapsed > 1000:
        raise DirectError("revocation_timeout")


async def exercise(
    peer: ControlPeer, node: Pairing, exchange: Negotiation, trial: Trial, path: str
) -> None:
    """验证无 MQTT 的连续操作、空闲存活及按需媒体，不自动恢复失败连接。

    :param peer: 由调用方负责最终关闭的单条控制连接。
    :param node: 本机配对状态。
    :param exchange: 本轮已核实的双向握手。
    :param trial: 本机批准的试验参数。
    :param path: 已验证的脱敏控制路径。
    """
    start = time.monotonic()
    session = ControlSession(peer, exchange, watch=bool(trial.views))
    side = "B" if session.requester else "A"
    viewing = Viewing(session, trial.stun)
    if peer.video_tracks:
        raise DirectError("idle_video")
    report("control_open", side=side, path=path, video_tracks=peer.video_tracks)

    async def execute() -> None:
        """在同一个通道上按双方预先确定的试验顺序核验交付。"""
        nonlocal viewing
        # 普通观看放在查询序列中间，撤权验收则让最后一次观看保持到最后一条查询之后。
        last = trial.queries if trial.revoke else (trial.queries + trial.views) // 2
        for seq in range(1, trial.queries + 1):
            if seq == trial.queries // 2 + 1:
                await asyncio.sleep(trial.hold)
            await query_sample(session, seq)
            if last - trial.views < seq <= last:
                viewing = Viewing(session, trial.stun)
                interrupt = trial.revoke and seq == last
                async with asyncio.timeout(15):
                    if session.requester:
                        await viewing.view(interrupt=interrupt)
                    else:
                        await viewing.serve(interrupt=interrupt)
                if not interrupt:
                    await viewing.verify_stopped()
        if session.requester:
            if trial.revoke:
                await session.expect_revocation()
            else:
                require(await session.request("finish", {}), {})
        else:
            end = await session.receive("finish")
            require(end.body, {})
            if trial.revoke:
                await _revoke(node, exchange, peer, viewing)
            else:
                session.send("finish", {}, response=end)

    try:
        await session.run(trial.options(), execute)
        if not trial.revoke:
            await peer.finish_control()
    finally:
        await viewing.close()
    if trial.views and trial.revoke:
        await viewing.verify_stopped()
    if peer.video_tracks:
        raise DirectError("idle_video")
    report(
        "control_complete",
        side=side,
        path=path,
        queries=trial.queries,
        heartbeats=session.heartbeats,
        video_tracks=peer.video_tracks,
        hold_ms=trial.hold * 1000,
        signal_released=True,
        revoked=trial.revoke and not session.requester,
        stopped=True,
        elapsed_ms=round((time.monotonic() - start) * 1000),
    )
