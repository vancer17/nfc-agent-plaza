"""P2-R1 双网络命名空间直连验收，仅使用 test_network.sh 创建的临时身份和 TLS 服务。

A 模拟一次已批准的配对事务，B 演练丢失回执，通过真实信令向 A 恢复状态。
双端验证心跳、双向消息、重建后的新一轮通道、关闭 Broker 后撤权与旧通道失效。
"""

import asyncio
import os
import signal
import sys
import threading
import time
from pathlib import Path

from plaza_mqtt import Account, Failure, Pairing, Relation, Route, SignalSession
from plaza_rtc import DirectError

from store_link import Network


def pairing(root: Path, side: str) -> Pairing:
    """恢复隔离节点的持久化配对记录。

    :param root: 临时私有目录。
    :param side: A 或 B。
    """
    return Pairing(
        root / side,
        root / side / "pair-state",
        root / "issuer/issuer.pub",
        root / "status.bin",
        "localhost",
        persistent=True,
    )


def seed(root: Path, *, lose_receipt: bool = True) -> str:
    """构造双方已经批准的临时配对。原配对口令不写入文件。

    :param root: 仅供当前 A 和 B 使用的临时目录。
    :param lose_receipt: 是否模拟 B 丢失最终回执。
    """
    a, b = pairing(root, "A"), pairing(root, "B")
    invitation, token = a.invite("entry")
    application, claim = b.join(token)
    first, preview = invitation.inspect(claim)
    second = application.inspect(preview)
    assert first == second
    left, receipt = invitation.approve(first, second.code)
    application.receipt(receipt)
    right = application.approve(first.code)
    confirmation = b.pending(right.tag)
    result = invitation.commit(confirmation.packet)
    if not lose_receipt:
        confirmation.accept(result)
    assert left.tag == right.tag
    return left.tag


def recover(root: Path, node: Pairing, tag: str) -> None:
    """在同一精确主题核验 A 的最终确认，验证丢回执无需再次授权。

    :param root: 本轮临时设备与 CA 路径。
    :param node: 尚未取得最终回执的 B。
    :param tag: 本轮待确认关系标签。
    """
    with SignalSession(
        Route(root / "ca.crt", local=True), Account.read(root / "B/account.json")
    ) as session:
        for _ in range(6):
            confirm = node.pending(tag, retry=True)
            session.listen(tag, confirm.packet.recipient)
            try:
                session.send(confirm.packet)
                until = time.monotonic() + 1
                while (remaining := until - time.monotonic()) > 0:
                    try:
                        confirm.accept(session.receive(remaining))
                        return
                    except ValueError:
                        continue
            except Failure as error:
                if str(error) not in {"timeout_signal", "signal_no_subscribers"}:
                    raise
                time.sleep(0.1)
    raise AssertionError("未恢复配对回执")


async def checkpoint(path: Path) -> None:
    """等待另一个端点的测试进度，信令和业务均不经过标记文件。

    :param path: 临时目录中的空标记。
    """
    async with asyncio.timeout(15):
        while not path.is_file():
            await asyncio.sleep(0.025)


def mqtt_running() -> bool:
    """检查本进程是否仍持有 Paho 回调线程，不打印客户端标识。"""
    return any(t.name.startswith("paho-mqtt-client-") for t in threading.enumerate())


async def cancel_dial(network: Network, relation: Relation) -> None:
    """真实 Broker 等待对端时模拟关闭功能，并且检验重复重连不会新建会话。

    :param network: 本地节点拨号入口。
    :param relation: 来源已确认的当前配对。
    """
    pending = asyncio.create_task(network.reconnect(relation))
    try:
        async with asyncio.timeout(5):
            while not mqtt_running():
                await asyncio.sleep(0.025)
        network.retry(relation.tag)
        try:
            await network.connect(relation)
        except DirectError as error:
            assert error.stage == "busy"
        else:
            raise AssertionError("同一关系并发拨号")
    finally:
        pending.cancel()
        async with asyncio.timeout(2):
            result = await asyncio.gather(pending, return_exceptions=True)
        assert isinstance(result[0], asyncio.CancelledError)
        assert not mqtt_running()


async def early_close(network: Network, relation: Relation) -> None:
    """在 MQTT 尚未自动释放时中断关闭等待，验证幂等关停和阻塞读任务退出。

    :param network: 当前运行的互联入口。
    :param relation: 双端均已完成确认的配对。
    """
    link = await network.connect(relation)
    assert not link.signal_released
    waiting = asyncio.create_task(link.receive())
    closing = asyncio.create_task(link.close())
    await asyncio.sleep(0)
    closing.cancel()
    await asyncio.gather(closing, return_exceptions=True)
    async with asyncio.timeout(2):
        await link.close()
        try:
            await waiting
        except DirectError as error:
            assert error.stage == "closed"
        else:
            raise AssertionError("退出中的读任务仍收到数据")
    assert link.signal_released and not mqtt_running()


async def run(root: Path, side: str) -> None:
    """建立真实直连、验证取消和关闭，随后分别核验独立心跳和有向数据。

    :param root: 测试脚本在主机新建的私有目录。
    :param side: 当前 netns 对应的端点。
    """
    source = side == "A"
    tag_path = root / "relationship"
    if source:
        tag = seed(root)
        tag_path.write_text(tag)
        (root / "prepared").touch()
    await checkpoint(root / "prepared")
    tag = tag_path.read_text()
    node = pairing(root, side)
    network = Network(
        root / side,
        root / "issuer/issuer.pub",
        root / "status.bin",
        "localhost",
        root / "ca.crt",
        None,
    )
    if source:
        network.answer_status = node.answer_status
        await cancel_dial(network, node.active(tag))
        (root / "cancelled").touch()
    else:
        await checkpoint(root / "cancelled")
        await asyncio.sleep(0.4)
        await asyncio.to_thread(recover, root, node, tag)
    relation = node.active(tag)
    await early_close(network, relation)
    print(side, "cancellation, pending read and early release OK")
    for generation in (1, 2):
        async with asyncio.timeout(25):
            link = await (
                network.connect(relation)
                if generation == 1
                else network.reconnect(relation)
            )
        try:
            await asyncio.sleep(3.2)
            assert link.signal_released and link.heartbeats >= 1
            print(side, generation, link.path, "mqtt released, heartbeat OK")
            if generation == 2 and source:
                pid = int(os.environ["BROKER_PID"])
                assert Path(f"/proc/{pid}/comm").read_text().strip() == "mosquitto"
                os.kill(pid, signal.SIGTERM)
                async with asyncio.timeout(2):
                    while Path(f"/proc/{pid}").exists():
                        await asyncio.sleep(0.05)
                (root / "stopped").touch()
            if generation == 2:
                await checkpoint(root / "stopped")
                async with asyncio.timeout(16):
                    while link.heartbeats < 2:
                        await asyncio.sleep(0.1)
            request: dict[str, object] = {
                "op": "traffic.summary.read",
                "generation": generation,
            }
            response: dict[str, object] = {
                "entries": None,
                "complete": False,
                "门线": "东门",
                "generation": generation,
            }
            changed: dict[str, object] = {"op": "grant.changed", "version": generation}
            async with asyncio.timeout(5):
                if source:
                    assert await link.receive() == request
                    await link.send(response)
                    await link.send(changed)
                    assert await link.receive() == {"done": True}
                else:
                    await link.send(request)
                    assert await link.receive() == response
                    assert await link.receive() == changed
                    await link.send({"done": True})
                    await checkpoint(root / f"complete{generation}")
                if source:
                    (root / f"complete{generation}").touch()
            if generation == 2 and source:
                node.revoke(tag)
                try:
                    await link.send(response)
                except DirectError as error:
                    assert error.stage == "authorization"
                else:
                    raise AssertionError("已撤销仍可发送")
        finally:
            await link.close()
        try:
            await link.receive()
        except DirectError:
            pass
        else:
            raise AssertionError("关闭后仍收到旧帧")
    print(side, "recovery, duplex, broker outage and revocation OK")


if __name__ == "__main__":
    asyncio.run(run(Path(sys.argv[1]), sys.argv[2]))
