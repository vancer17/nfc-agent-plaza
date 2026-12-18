"""受限媒体试验子进程，两端只发布测试网地址，不接触真实网卡、邮箱和摄像头。

本机匿名管道仅传递逐行 JSON 字符串以保留 SDP 原始换行。网络上的信令和
会话关联完全使用 Core Calls；父进程核验服务商转递的原件后才会写回管道。
"""

import asyncio
import json
import sys

from .peer import Peer


def transfer(sdp: str) -> str:
    """把原生 SDP 交给父进程的真实信令链路，同步等待对端收到的副本。

    :param sdp: 当前隔离端点的本地描述。
    :return: 完整匹配的对端描述。
    """
    print(json.dumps(sdp), flush=True)
    received: object = json.loads(sys.stdin.readline(131072))
    if not isinstance(received, str) or received != sdp:
        raise ValueError("信令转递内容发生变化")
    return received


async def run() -> None:
    """创建一对全新端点，校验真实候选路径并完成一次合成客流问答。"""
    origin, destination = Peer(lab=True), Peer(lab=True)
    try:
        offer = transfer(await origin.offer())
        answer = transfer(await destination.answer(offer))
        await origin.accept(answer)
        paths = await asyncio.gather(origin.check(), destination.check())
        if list(paths) != ["host->host", "host->host"]:
            raise ConnectionError("实验网出现非直连路径")
    finally:
        await asyncio.gather(origin.close(), destination.close())


if __name__ == "__main__":
    asyncio.run(run())
