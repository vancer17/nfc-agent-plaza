"""P2-R1 单关系直连与恢复。服务负责检查业务授权和启用状态，本层复核配对证明。

每次尝试重新读取身份与清单，按 R0 选定的网络策略执行一次真实协商。
只有持有当前关系的节点能够开始接触，停止服务时取消调用即可释放待办。
"""

import asyncio
import logging
import ssl
import time
from collections.abc import Callable
from contextlib import ExitStack
from pathlib import Path

from paho.mqtt.client import WebsocketConnectionError
from plaza_mqtt import (
    RETRYABLE,
    Account,
    Failure,
    Negotiation,
    Pairing,
    PublishPacer,
    Relation,
    Rendezvous,
    Route,
    Signal,
    SignalSession,
    Window,
    backoff,
    synchronized,
)
from plaza_rtc import ControlPeer, DirectError

from .net_link import Link
from .net_signal import Handshake

__all__ = ["Link", "Network"]


class Network:
    """节点级拨号入口。单关系独占协商，所有拨号共用发布限额和两个 ICE 名额。"""

    def __init__(
        self,
        device: Path,
        pin: Path,
        status: Path,
        host: str,
        ca: Path,
        stun: str | None,
        *,
        state: Path | None = None,
        wss: bool = False,
    ) -> None:
        """记录受信路径，构造时不启动任何网络或读取凭据。

        :param device: 本机离线激活目录。
        :param pin: 已固定的签发方公钥。
        :param status: 最新签名清单。
        :param host: 本机安装时绑定的部署主机名。
        :param ca: 本机明确允许的 Broker CA。
        :param stun: 经部署确认的单个 STUN 服务或空值。
        :param state: 长期配对记录私有目录。
        :param wss: 本机部署显式选用的 MQTT WebSocket 入口。
        """
        self._device = device
        self._pin = pin
        self._status = status
        self._state = state or device / "pair-state"
        self._route = Route(ca, wss=wss, local=host == "localhost")
        if host != self._route.host:
            raise DirectError("authorization")
        self._stun = stun
        self._pacer = PublishPacer()
        self._slots = asyncio.Semaphore(2)
        self._wake: dict[str, asyncio.Event] = {}
        self.problem: str | None = None
        self.answer_status: Callable[[Signal], Signal] | None = None

    def _waiting(self) -> None:
        """订阅成功但尚未收到对端签名问候或回应，支持页面区分投递与直连故障。"""
        self.problem = "contact"

    def _report(self, stage: str) -> None:
        """只向工作台提供有限分类，不转交异常原文和底层地址。

        :param stage: 连接层内部故障阶段。
        """
        if stage in {"authorization", "certificate", "broker", "clock"}:
            self.problem = stage
        elif stage in {"contact", "window"}:
            self.problem = "contact"
        elif stage in RETRYABLE:
            self.problem = "ice"
        else:
            self.problem = "protocol"

    async def _dial(self, relation: Relation, remaining: Callable[[], float]) -> Link:
        """仅使用本端已确认、仍与调用者一致的关系。失败时先清理再返回。

        :param relation: 经业务侧复核的配对记录。
        :param remaining: 当前接触窗口剩余秒数。
        """
        # 信任材料和本地 CA 的文件错误不能降格为可重试的网络故障。
        try:
            node = Pairing(
                self._device,
                self._state,
                self._pin,
                self._status,
                self._route.host,
                persistent=True,
            )
            account = Account.read(self._device / "account.json")
            if (
                node.active(relation.tag) != relation
                or account.username != node.peer.username
            ):
                raise DirectError("authorization")
            job = Negotiation(
                node, relation.reference, control=True, recovery=True, federation=True
            )
            job.check()
            signal = SignalSession(self._route, account, negotiation=True)
        except ssl.SSLError:
            raise DirectError("certificate") from None
        except (ValueError, OSError):
            raise DirectError("authorization") from None
        peer = ControlPeer(self._stun, authorize=job.check, monitor_addresses=True)
        stack = ExitStack()
        try:
            handshake = Handshake(
                job, signal, self._pacer, self.answer_status, self._waiting
            )
            path = await handshake.run(stack, peer, remaining)
            return Link(peer, job, path, signal, stack)
        except BaseException:
            await asyncio.gather(peer.close(), asyncio.to_thread(stack.close))
            raise

    async def _attempt(
        self, relation: Relation, remaining: Callable[[], float]
    ) -> Link:
        """将可恢复环境故障与需要人工处理的身份、证书和策略问题分开。

        :param relation: 当前唯一的配对关系。
        :param remaining: 等待调度后重新检查相遇时间。
        """
        try:
            async with self._slots:
                if remaining() <= 0:
                    raise DirectError("window")
                link = await self._dial(relation, remaining)
                self.problem = None
                return link
        except Failure as error:
            if str(error).endswith("_denied"):
                raise DirectError("authorization") from None
            if str(error) in {"timeout_signal", "signal_no_subscribers"}:
                raise DirectError("contact") from None
            raise DirectError("broker") from None
        except ssl.SSLCertVerificationError:
            raise DirectError("certificate") from None
        except (FileNotFoundError, PermissionError, ValueError):
            raise DirectError("authorization") from None
        except (OSError, WebsocketConnectionError):
            raise DirectError("broker") from None

    async def connect(self, relation: Relation) -> Link:
        """发起一次直连，双方须在短时信令窗口内上线。

        :param relation: 已验证的本机关系。
        """
        if relation.tag in self._wake:
            raise DirectError("busy")
        if not synchronized():
            self.problem = "clock"
            raise DirectError("clock")
        self._wake[relation.tag] = asyncio.Event()
        deadline = time.monotonic() + 15
        try:
            return await self._attempt(relation, lambda: deadline - time.monotonic())
        except DirectError as error:
            self._report(error.stage)
            raise
        finally:
            self._wake.pop(relation.tag)

    def retry(self, tag: str) -> None:
        """唤醒本机已有的待恢复关系，不新建关系或重置故障年龄。

        :param tag: 关系随机路由。
        """
        if wake := self._wake.get(tag):
            wake.set()

    async def reconnect(self, relation: Relation) -> Link:
        """使用公共窗口与手动唤醒恢复，身份无效直接退出，由上层取消停用的关系。

        :param relation: 已验证的本机配对关系，业务有效期单独管理。
        """
        if relation.tag in self._wake:
            raise DirectError("busy")
        schedule = Rendezvous(relation.tag, time.time(), time.monotonic())
        wake = asyncio.Event()
        self._wake[relation.tag] = wake
        failures = 0

        def poll() -> Window:
            """所有相遇判断共用 R0 的北京时区调度，校时失败时暂停尝试。"""
            manual = wake.is_set()
            wake.clear()
            synced = synchronized()
            if not synced:
                self.problem = "clock"
            elif self.problem == "clock":
                self.problem = None
            return schedule.poll(
                time.time(), time.monotonic(), manual=manual, synced=synced
            )

        try:
            while True:
                window = poll()
                delay = window.wait
                if window.active:
                    try:
                        return await self._attempt(relation, lambda: poll().remaining)
                    except DirectError as error:
                        self._report(error.stage)
                        if error.stage not in RETRYABLE and error.stage != "broker":
                            raise
                        if failures == 0 or failures & (failures - 1) == 0:
                            logging.getLogger(__name__).info(
                                "互联连接未建立，等待重试，阶段 %s", error.stage
                            )
                        delay = min(backoff(failures), poll().remaining)
                        failures += 1
                if delay > 0:
                    try:
                        await asyncio.wait_for(wake.wait(), min(15, delay))
                    except TimeoutError:
                        pass
        finally:
            self._wake.pop(relation.tag)
