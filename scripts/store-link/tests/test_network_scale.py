"""手动运行 test_network.sh tests/test_network_scale.py 执行独立网络层采样。

使用一次配对的两台隔离节点和本地 TLS Broker。每轮完整放开信令，真实直连
传输合成请求与答复，未包含浏览器、账户和 P1 仓储时间。失败时记录未测数量。
"""

import asyncio
import json
import math
import sys
import time
from pathlib import Path

from plaza_rtc import DirectError
from test_network_peer import checkpoint, pairing, seed

from store_link import Link, Network

_NEW = 30
_RECOVER = 10
_REUSE = 30


def stats(values: list[float], target: int) -> dict[str, int | float]:
    """以最近秩计算当前成功样本的耗时分位，未完成样本不计作成功。

    :param values: 已核实答复的毫秒耗时列表。
    :param target: 计划测量次数。
    """
    result: dict[str, int | float] = {"completed": len(values), "planned": target}
    if values:
        ordered = sorted(values)
        for name, p in (("p50", 0.50), ("p95", 0.95), ("max", 1.0)):
            result[name] = round(ordered[math.ceil(len(values) * p) - 1], 3)
    return result


async def exchange(link: Link, source: bool, round_id: int) -> None:
    """使用单轮请求标识检验双向答复，不在客户端缓存命中。

    :param link: 当前代次的真实 WebRTC 连接。
    :param source: 当前端是否为 A。
    :param round_id: 跨轮和跨代绝不重复的序号。
    """
    request: dict[str, object] = {"op": "traffic.summary.read", "test": round_id}
    answer: dict[str, object] = {
        "test": round_id,
        "entries": round_id % 7,
        "complete": True,
    }
    async with asyncio.timeout(3):
        if source:
            assert await link.receive() == request
            await link.send(answer)
        else:
            await link.send(request)
            assert await link.receive() == answer


async def measure(root: Path, side: str) -> None:
    """B 从首次调用或请求故障注入开始计时，收到并核对对应回包后停止计时。

    :param root: 临时测试目录，进度标志不传送业务和信令。
    :param side: 节点 A 或 B。
    """
    source = side == "A"
    ref = root / "relationship"
    if source:
        ref.write_text(seed(root, lose_receipt=False))
        (root / "prepared").touch()
    await checkpoint(root / "prepared")
    relation = pairing(root, side).active(ref.read_text())
    network = Network(
        root / side,
        root / "issuer/issuer.pub",
        root / "status.bin",
        "localhost",
        root / "ca.crt",
        None,
    )
    fresh: list[float] = []
    resumed: list[float] = []
    reused: list[float] = []
    released = 0
    link: Link | None = None
    failure = ""
    phase = "new"
    try:
        for current in range(1, _NEW + _RECOVER + 1):
            if current <= _NEW:
                if link:
                    await link.close()
                (root / f"{side}.{current}").touch()
                await checkpoint(root / f"{'B' if source else 'A'}.{current}")
                start = time.monotonic()
                async with asyncio.timeout(12):
                    link = await network.connect(relation)
            else:
                phase = "recovery"
                assert link
                start = time.monotonic()
                async with asyncio.timeout(20):
                    if source:
                        assert await link.receive() == {"drop": current}
                    else:
                        await link.send({"drop": current})
                        try:
                            await link.receive()
                        except DirectError as error:
                            assert error.stage == "closed"
                        else:
                            raise AssertionError("意外收到旧连接消息")
                    await link.close()
                    link = await network.reconnect(relation)
            assert link.path == "v6:host-host"
            await exchange(link, source, current)
            (fresh if current <= _NEW else resumed).append(
                (time.monotonic() - start) * 1000
            )
            async with asyncio.timeout(5):
                while not link.signal_released or not link.heartbeats:
                    await asyncio.sleep(0.025)
            released += 1
            (root / f"{side}.released.{current}").touch()
            await checkpoint(root / f"{'B' if source else 'A'}.released.{current}")
        assert link
        phase = "reuse"
        for index in range(_REUSE):
            assert link.signal_released
            start = time.monotonic()
            await exchange(link, source, _NEW + _RECOVER + 1 + index)
            reused.append((time.monotonic() - start) * 1000)
            await asyncio.sleep(0.15)
        if source:
            await checkpoint(root / "reuse.done")
        else:
            (root / "reuse.done").touch()
    except BaseException as error:
        failure = (
            error.stage if isinstance(error, DirectError) else type(error).__name__
        )
        raise
    finally:
        if not source or failure:
            print(
                json.dumps(
                    {
                        "side": side,
                        "topology": "isolated-v6:host-host",
                        "units": "ms",
                        "new": stats(fresh, _NEW),
                        "recovery": stats(resumed, _RECOVER),
                        "reuse": stats(reused, _REUSE),
                        "mqtt_released": released,
                        "failure": failure,
                        "failed_phase": phase if failure else "",
                    }
                )
            )
        if link:
            await link.close()


if __name__ == "__main__":
    asyncio.run(measure(Path(sys.argv[1]), sys.argv[2]))
