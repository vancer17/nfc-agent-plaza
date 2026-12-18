"""M5 单关系恢复试验。时间计划与每一代连接分离，任何新代次先完整结束旧代次。

试验只在既有 M2 授权内查询固定合成数据。没有自动视频、任意业务指令、后台服务
或跨关系调度。可选的私有标记只供外部测试注入故障，绝不充当配对或信令。
"""

import asyncio
import hashlib
import os
import signal
import ssl
import stat
import time
from collections.abc import Awaitable, Callable
from pathlib import Path

from paho.mqtt.client import WebsocketConnectionError

from plaza_rtc import ControlPeer, DirectError

from .checks import report
from .control import ControlSession, require
from .control_trial import query_sample
from .credentials import write_file
from .negotiation import Negotiation
from .rendezvous import Rendezvous, Window
from .transport import Failure

_RETRYABLE = frozenset(
    {
        "closed",
        "path",
        "network",
        "heartbeat",
        "control_timeout",
        "expired",
        "ice",
        "ready",
        "dtls",
        "no_candidate",
        "stun_dns",
        "contact",
        "window",
    }
)
_BACKOFF = (1, 2, 4, 8, 12)


class Recovery:
    """在关系独占锁内串行重建。一次试验有总时限和尝试次数上限。"""

    def __init__(
        self,
        side: str,
        initial: Negotiation,
        *,
        limit: int,
        rounds: int,
        age: int,
        probe: Path | None,
        synchronized: Callable[[], bool],
    ) -> None:
        """冻结本机试验参数，保留初始关系以便每轮重新检查。

        :param side: 已核实的来源端或接收端。
        :param initial: 当前授权与稳定角色。
        :param limit: 本进程总秒数预算。
        :param rounds: 临时试验允许建立的连接总数，零为保持到时限。
        :param age: 临时试验的初始失联秒数，不修改系统时间。
        :param probe: 故障注入用本轮私有目录。
        :param synchronized: 本地时钟同步状态检查。
        """
        self._side = side
        self._initial = initial
        self._probe = probe
        self._rounds = rounds
        self._sync = synchronized
        self._recheck = 0.0
        self._synced = False
        self._manual = asyncio.Event()
        self._since = time.monotonic()
        self._clock_base = time.time() - self._since
        self._deadline = self._since + limit
        self._schedule = Rendezvous(initial.tag, time.time(), self._since, age=age)
        self._attempt = 0
        self._connected = False
        self._seen: set[str] = set()
        self._index = 1
        if probe:
            meta = probe.lstat()
            if (
                not stat.S_ISDIR(meta.st_mode)
                or meta.st_uid != os.getuid()
                or meta.st_mode & 0o077
            ):
                raise DirectError("file_permissions")
            # 此序号只决定实验何时结束。协商挑战始终重新生成，绝不从磁盘恢复。
            while (
                self._index <= rounds
                and (probe / f"{side}.{self._index}.ready").is_file()
            ):
                self._index += 1
            if self._index > rounds:
                raise DirectError("completed")

    def record(self, event: str, **fields: str | float | bool) -> None:
        """仅输出本地阶段和测量值，不包含对端消息或网络地址。

        :param event: 恢复阶段。
        :param fields: 调用方已经限制的测量值。
        """
        report(
            "recovery_" + event,
            side=self._side,
            index=self._index,
            monotonic_ms=time.monotonic_ns() // 1_000_000,
            **fields,
        )

    def _mark(self, phase: str) -> None:
        """先输出成功或失联回执，再通知外部试验进程可以注入或解除故障。

        :param phase: 本端独立验证的阶段。
        """
        if self._probe:
            write_file(self._probe / f"{self._side}.{self._index}.{phase}", b"")

    def _poll(self) -> Window:
        """等待期间持续复核关系，时钟不可信时不发起连接。"""
        self._initial.check()
        now = time.monotonic()
        if abs(time.time() - now - self._clock_base) > 3:
            self._recheck = 0
            self._clock_base = time.time() - now
        if now >= self._recheck:
            self._synced = self._sync()
            self._recheck = time.monotonic() + (15 if self._synced else 1)
        manual = self._manual.is_set()
        self._manual.clear()
        window = self._schedule.poll(
            time.time(), time.monotonic(), manual=manual, synced=self._synced
        )
        if window.diagnostic != "ok":
            self.record("clock", diagnostic=window.diagnostic)
        if manual and self._synced:
            self.record("clock", diagnostic="manual")
        return window

    def remaining(self) -> float:
        """返回当前允许持续接触对端的单调秒数。"""
        return max(0.0, min(self._poll().remaining, self._deadline - time.monotonic()))

    def retry_now(self) -> None:
        """合并本机的立即重连请求，不中断已验证的活跃连接。"""
        if not self._connected:
            self._manual.set()

    async def _wait(self, seconds: float) -> None:
        """退避及休眠期间允许本机人工唤醒，保持撤权复核。

        :param seconds: 最长等待时间。
        """
        until = min(time.monotonic() + seconds, self._deadline)
        while (delay := until - time.monotonic()) > 0:
            self._initial.check()
            try:
                await asyncio.wait_for(self._manual.wait(), min(0.5, delay))
                return
            except TimeoutError:
                if abs((time.time() - time.monotonic()) - self._clock_base) > 3:
                    return

    async def serve(self, peer: ControlPeer, exchange: Negotiation) -> None:
        """释放 MQTT 后重新核实双向心跳和合成查询，故障前的操作一律不重放。

        :param peer: 本轮唯一已验证的控制通道。
        :param exchange: 双方新挑战和完整描述绑定的授权。
        """
        session = ControlSession(peer, exchange, watch=False)
        label = hashlib.sha256(
            ("m5-receipt/" + session.binding).encode("ascii")
        ).hexdigest()[:16]
        if label in self._seen or peer.video_tracks:
            raise DirectError("generation")
        self._seen.add(label)
        final = self._index == self._rounds

        async def verify() -> None:
            """验证双方都能在新代次上完成一次有向问答，其他时间只保持控制心跳。"""
            await query_sample(session, self._index)
            peer.check_control()
            self._connected = True
            self.record(
                "ready",
                session=label,
                leader=exchange.leader,
                sample=12,
                signal_released=True,
                heartbeats=session.heartbeats,
                video_tracks=peer.video_tracks,
                elapsed_ms=round((time.monotonic() - self._since) * 1000),
            )
            self._mark("ready")
            if not final:
                await session.idle()
            elif session.requester:
                require(await session.request("finish", {}), {})
            else:
                end = await session.receive("finish")
                require(end.body, {})
                session.send("finish", {}, response=end)

        await session.run(
            {"mode": "recover", "final": final},
            verify,
            limit=max(1, self._deadline - time.monotonic() + 1),
        )
        await peer.finish_control()

    async def _cycle(self, connect: Callable[[], Awaitable[None]]) -> str:
        """仅将已知链路故障降为可重试结果，身份或协议异常直接结束。

        :param connect: 独占的本轮建立、服务和关闭流程。
        """
        try:
            await connect()
        except DirectError as exc:
            if exc.stage not in _RETRYABLE:
                raise
            return exc.stage
        except Failure as exc:
            if str(exc).endswith("_denied"):
                raise DirectError("authorization") from None
            if str(exc) in {"timeout_signal", "signal_no_subscribers"}:
                return "delivery"
            return "broker"
        except ssl.SSLCertVerificationError:
            raise DirectError("certificate") from None
        except (FileNotFoundError, PermissionError):
            raise DirectError("authorization") from None
        except (OSError, WebsocketConnectionError):
            return "broker"
        return ""

    async def _run(self, connect: Callable[[], Awaitable[None]]) -> None:
        """所有退避均保留故障起点，成功后再次失联才重置。

        :param connect: 新一轮协商工厂。
        """
        self.record("start", leader=self._initial.leader, offset=self._schedule.offset)
        failures = 0
        while self._attempt < 64:
            if time.monotonic() >= self._deadline:
                raise DirectError("recovery_limit")
            window = self._poll()
            if not window.active:
                self.record(
                    "wait", period=window.period, wait_ms=round(window.wait * 1000)
                )
                await self._wait(window.wait)
                continue
            if time.monotonic() >= self._deadline:
                raise DirectError("recovery_limit")
            self._attempt += 1
            self._connected = False
            stage = await self._cycle(connect)
            if not stage:
                self.record("complete", attempt=self._attempt)
                return
            if self._connected:
                self._connected = False
                self._since = time.monotonic()
                self.record("lost", stage=stage)
                self._mark("lost")
                self._index += 1
                self._schedule = Rendezvous(self._initial.tag, time.time(), self._since)
                failures = 0
                continue
            if stage == "window" and not self.remaining():
                continue
            delay: float = _BACKOFF[min(failures, len(_BACKOFF) - 1)]
            failures += 1
            delay = min(float(delay), self.remaining())
            self.record(
                "retry",
                stage=stage,
                delay_ms=round(delay * 1000),
                attempt=self._attempt,
            )
            await self._wait(delay)
        raise DirectError("attempt_limit")

    async def run(self, connect: Callable[[], Awaitable[None]]) -> None:
        """SIGUSR1 仅向本端申请立即监听，所有路径均保留外层时间预算。

        :param connect: 由调用方创建新身份视图与新 PeerConnection。
        """
        loop = asyncio.get_running_loop()
        loop.add_signal_handler(signal.SIGUSR1, self.retry_now)
        try:
            async with asyncio.timeout_at(self._deadline):
                await self._run(connect)
        except TimeoutError:
            if self._connected and not self._rounds:
                self.record("complete", attempt=self._attempt)
                return
            raise DirectError("recovery_limit") from None
        finally:
            loop.remove_signal_handler(signal.SIGUSR1)
