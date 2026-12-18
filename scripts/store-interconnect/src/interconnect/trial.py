"""门店互联 P2-R0 验收流程。

实验和真实邮箱共用 Core、配对和呼叫路径。真实邮箱场景只使邮件离开主机，
两个 WebRTC 端点始终留在无默认路由的隔离网络，结果不代表公网 ICE 成功率。
"""

import json
import os
import socket
import subprocess
import sys
import tempfile
import time
from pathlib import Path
from typing import IO

from .core import Node, connect, pair
from .credentials import Account, runtime
from .mirror import mirror
from .status import report


def _read(stream: IO[str]) -> str:
    """从可信本地媒体进程读取一个有界 SDP。

    :param stream: 仅父子进程持有的管道。
    :return: 原生 SDP 字符串。
    """
    sdp: object = json.loads(stream.readline(131072))
    if not isinstance(sdp, str) or len(sdp) > 65536 or not sdp.startswith("v=0\r\n"):
        raise ValueError("缺少标准 SDP")
    return sdp


def call_once(caller: Node, receiver: Node, live: bool, pause: bool) -> tuple[int, int]:
    """经原生 Calls 双向转递，不另发回执或逐条发送 ICE 候选。

    :param caller: 发起方节点。
    :param receiver: 被邀请节点。
    :param live: 真实邮件试验时另起隔离媒体空间。
    :param pause: 仅模拟邮箱中暂停接收，检验补收。
    :return: Offer、Answer 分别耗费的毫秒数。
    """
    caller.refresh_idle_transport()
    receiver.refresh_idle_transport()
    command = ["-m", "interconnect.media"]
    if live:
        launcher = Path(__file__).resolve().parents[2] / "isolated.sh"
        command = [str(launcher), "105", *command]
    else:
        command = [sys.executable, "-B", *command]
    with subprocess.Popen(
        command,
        text=True,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        env={**os.environ, "PYTHON": sys.executable},
    ) as process:
        try:
            incoming, outgoing = process.stdout, process.stdin
            if incoming is None or outgoing is None:
                raise RuntimeError("缺少隔离媒体管道")
            offer = _read(incoming)
            if pause:
                receiver.rpc.stop_io(receiver.account_id)
            start = time.monotonic()
            deadline = start + (60 if live else 10)
            sent = caller.rpc.place_outgoing_call(
                caller.account_id, caller.require_chat(), offer, False
            )
            if pause:
                time.sleep(0.65)
                receiver.rpc.start_io(receiver.account_id)
            first = receiver.wait("IncomingCall", deadline)
            received = receiver.verify(first, offer, deadline)
            mid = time.monotonic()
            print(json.dumps(first["place_call_info"]), file=outgoing, flush=True)
            answer = _read(incoming)
            receiver.require_chat()
            receiver.rpc.accept_incoming_call(receiver.account_id, received, answer)
            last = caller.wait("OutgoingCallAccepted", deadline)
            caller.verify(last, answer, deadline, sent)
            end = time.monotonic()
            print(json.dumps(last["accept_call_info"]), file=outgoing, flush=True)
            if process.wait(timeout=15):
                raise ConnectionError("隔离媒体验证失败")
            report(
                "datachannel",
                elapsed_ms=round((time.monotonic() - start) * 1000),
                offer_ms=round((mid - start) * 1000),
                answer_ms=round((end - mid) * 1000),
                value=12,
                ice="isolated-host",
            )
            caller.rpc.end_call(caller.account_id, sent)
            ended = receiver.wait("CallEnded", time.monotonic() + (35 if live else 8))
            if ended.get("msg_id") != received:
                raise PermissionError("拒绝错误呼叫的结束通知")
            return round((mid - start) * 1000), round((end - mid) * 1000)
        finally:
            if process.poll() is None:
                process.terminate()


def trial(
    rounds: int,
    accounts: tuple[Account, Account] | None = None,
    *,
    simulate_polling: bool = False,
) -> None:
    """创建两个独立账号目录，双端配对并按轮次交替发起测试。

    :param rounds: 模拟邮箱可多轮。真实邮箱只执行一个请求及其反向应答。
    :param simulate_polling: 模拟一端不支持 IDLE，验证有限刷新。
    :param accounts: 仅真实试验需要的操作员本机授权。
    """
    live = accounts is not None
    if not 1 <= rounds <= 999 or (live and (rounds != 1 or simulate_polling)):
        raise ValueError("轮次超限")
    if not live and (
        os.geteuid() == 0
        or set(dict(socket.if_nameindex()).values()) != {"lo", "dummy0"}
    ):
        raise PermissionError("请用 lab.sh 在无外网的专用环境运行模拟邮箱")
    parent = runtime() if live else None
    with (
        tempfile.TemporaryDirectory(dir=parent) as root,
        mirror(Path(root), accounts) as boxes,
        connect(
            Path(root), "a", accounts[0] if accounts else None, inbox=boxes[0]
        ) as a,
        connect(
            Path(root),
            "b",
            accounts[1] if accounts else None,
            inbox=boxes[1],
            simulate_polling=simulate_polling,
        ) as b,
    ):
        report("core", nodes=2)
        try:
            # 完成新账号的初次 UID 同步后才允许另一端发起邀请，避免首封落入旧信范围。
            # 事件只充当就绪信号，不能用来证明服务商实际进入了 IDLE。
            ready = time.monotonic() + (35 if live else 8)
            for node in (a, b):
                node.wait("ImapInboxIdle", ready)
            start = time.monotonic()
            pair(b, a, start + (110 if live else 30 if simulate_polling else 12))
            report("securejoin", ms=round((time.monotonic() - start) * 1000))
            for index in range(rounds):
                caller, receiver = (a, b) if index % 2 == 0 else (b, a)
                pause = not live and index == 2
                timings = call_once(caller, receiver, live, pause)
                report(
                    "query",
                    round=index + 1,
                    offer_ms=timings[0],
                    answer_ms=timings[1],
                    interrupted=pause,
                    ice="isolated-host",
                    value=12,
                )
            if simulate_polling and not (
                b.counts["refresh"] and b.counts["imap-fake-idleing"]
            ):
                raise RuntimeError("未确认轮询降级")
        finally:
            for box in boxes:
                if box:
                    box.stop.set()
            labels = [x.provider.value for x in accounts] if accounts else ["a", "b"]
            for label, node in zip(labels, (a, b), strict=True):
                report(
                    "transport",
                    provider=label,
                    copied=len(node.inbox.copied) if node.inbox else None,
                    core_events=node.summary(),
                )
    report("complete", rounds=rounds)
