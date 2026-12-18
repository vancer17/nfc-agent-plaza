"""P2-R0-M6 隔离实验的非特权辅助工具。

本地账户只在新建的私有目录中生成，云端测试只解析固定的 MQTT 出口。
每个端点各用一个采样进程等待被测子进程结束，代理和 Broker 不计入端点开销。
"""

import csv
import json
import os
import re
import resource
import secrets
import socket
import string
import subprocess
import sys
import time
from collections import deque
from ipaddress import IPv4Address
from pathlib import Path

_SYMBOL = r"[A-Za-z][A-Za-z0-9]{0,18}(?:_[A-Za-z0-9]{1,18}){0,5}"
_FRAME = r"[A-Za-z_<>][A-Za-z0-9_<>]{0,48}@[1-9]\d{0,5}"
_FIELDS = {
    "event": _SYMBOL,
    "stage": _SYMBOL,
    "reason": rf"{_SYMBOL}|[A-Z][A-Za-z]{{1,40}}(?:Error|Exception)",
    "frames": rf"{_FRAME}(?: {_FRAME}){{0,4}}",
}


def _diagnose(root: Path, side: str) -> None:
    """仅在本轮失败时输出最后五条事件中的阶段、栈位置和受限索引。

    :param root: 一次性实验目录。
    :param side: 由上层启动器指定角色，不取自日志内容。
    """
    path = root / f"{side}.jsonl"
    if path.is_symlink() or not path.is_file() or path.stat().st_size > 2**21:
        return
    with path.open("rb") as log:
        for line in deque(log, maxlen=5):
            if len(line) > 8192:
                continue
            try:
                raw = json.loads(line)
            except (ValueError, RecursionError):
                continue
            if not isinstance(raw, dict):
                continue
            row: dict[str, str | int] = {}
            for key, pattern in _FIELDS.items():
                value = raw.get(key)
                if isinstance(value, str) and re.fullmatch(pattern, value):
                    row[key] = value
            for key in ("index", "frames"):
                value = raw.get(key)
                if type(value) is int and 0 <= value < 2**31:
                    row[key] = value
            if row:
                print(json.dumps(dict(side=side, **row)), file=sys.stderr)


def _pool(root: Path, stores: int) -> None:
    """用同一批随机账户生成发证输入和 Mosquitto 待散列文件。

    :param root: 一次性实验目录。
    :param stores: 店端数，另加一个总部账号。
    """
    with (
        (root / "accounts.csv").open("x", newline="") as data,
        (root / "passwords").open("x") as passwords,
    ):
        writer = csv.writer(data)
        writer.writerow(("username", "password"))
        for _ in range(stores + 1):
            name = secrets.token_hex(11)
            password = "".join(
                secrets.choice(string.ascii_letters + string.digits) for _ in range(32)
            )
            writer.writerow((name, password))
            passwords.write(f"{name}:{password}\n")


def _target(ca: Path, side: str) -> str:
    """只开放由 Route 限定的杭州实例地址及对应协议端口。

    :param ca: 云端测试 CA 文件。
    :param side: A 走 TLS，B 走 WSS。
    :return: 供宿主代理使用的 IPv4 地址和端口。
    """
    from plaza_mqtt import Route

    route = Route(ca, wss=side == "B")
    address = socket.getaddrinfo(
        route.host, route.port, socket.AF_INET, socket.SOCK_STREAM
    )[0][4][0]
    return f"{IPv4Address(address)}:{route.port}"


def _traffic(side: str) -> dict[str, int]:
    """采集本端两个接口的内核字节计数，不混入宿主或代理另一侧的流量。

    :param side: 指定门店或总部网络。
    :return: edge 为直连网卡，lo 为本端信令转接口，回环收发不可相加。
    """
    edge = "edge1" if side == "A" else "edge2"
    counters: dict[str, int] = {}
    for line in Path("/proc/net/dev").read_text().splitlines():
        name, _, values = line.partition(":")
        if name.strip() in ("lo", edge):
            interface = "lo" if name.strip() == "lo" else "edge"
            columns = values.split()
            counters[f"{interface}_rx_bytes"] = int(columns[0])
            counters[f"{interface}_tx_bytes"] = int(columns[8])
    if len(counters) != 4:
        raise RuntimeError("未检测到隔离接口")
    return counters


def _measure(root: Path, side: str, command: list[str]) -> int:
    """等待唯一的端点子进程，记录含启动、退场在内的实测 CPU、峰值内存和流量。

    :param root: 隔离目录，日志仅留至本次核验结束。
    :param side: A 为所有门店合计，B 为总部。
    :param command: 被测进程及其参数。
    :return: 端点的退出状态。
    """
    with (root / f"{side}.jsonl").open("x") as log:
        before = _traffic(side)
        start = time.monotonic_ns()
        result = subprocess.run(command, stdout=log, check=False)
        elapsed = time.monotonic_ns() - start
        usage = resource.getrusage(resource.RUSAGE_CHILDREN)
        metrics = {key: value - before[key] for key, value in _traffic(side).items()}
        metrics.update(
            wall_ms=elapsed // 1_000_000,
            user_ms=round(usage.ru_utime * 1000),
            system_ms=round(usage.ru_stime * 1000),
            max_rss_kib=usage.ru_maxrss,
        )
        (root / f"{side}.resources.json").write_text(json.dumps(metrics) + "\n")
    return result.returncode


if __name__ == "__main__":
    os.umask(0o077)
    if not os.getuid():
        raise SystemExit(2)
    mode, path, arg, *args = sys.argv[1:]
    if mode == "pool":
        _pool(Path(path), int(arg))
    elif mode == "target":
        print(_target(Path(path), arg))
    elif mode == "diagnose":
        _diagnose(Path(path), arg)
    elif mode == "measure":
        raise SystemExit(_measure(Path(path), arg, args))
    else:
        raise SystemExit(2)
