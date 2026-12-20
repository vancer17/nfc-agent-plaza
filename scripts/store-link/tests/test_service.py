"""P2-R1 双节点隔离验收控制器。通过与工作台相同的本机接口，不读取内部授权数据库。"""

from __future__ import annotations

import json
import os
import socket
import subprocess
import sys
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any
from uuid import uuid4

from plaza_mqtt import Identity

from store_link import digest, issue, notice

BASE = Path(__file__).resolve().parents[2] / "camera-edge"
OWNER = "demo-merchant"


def wait_for(check: Callable[[], Any], name: str, timeout: float = 24) -> Any:
    """使用有界轮询等待可观测状态。

    :param check: 无副作用的查询。
    :param name: 检查项目。
    :param timeout: 允许等待秒数。
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = check()
        if result:
            return result
        time.sleep(0.1)
    raise AssertionError(name)


def run(root: Path, traffic: Path, python: str) -> None:
    """两端均从无授权开始，验证真实协议、过期、停用、逐项恢复和撤销。

    :param root: 本次隔离目录。
    :param traffic: P1 测试配置目录。
    :param python: P1 运行时。
    """

    def call(side: str, op: str, *, reject: str = "", **params: Any) -> dict[str, Any]:
        """访问受限本机 socket，不把邀请和业务内容打印到日志。

        :param side: 端点。
        :param op: 操作。
        :param reject: 预期错误码。
        :param params: 补充动作字段。
        """
        data = {"op": op, "owner": OWNER, "actor": "admin", **params}
        if op not in {"status", "list", "summary", "readiness"}:
            data["key"] = str(uuid4())
        with socket.socket(socket.AF_UNIX) as client:
            client.settimeout(13)
            client.connect(str(root / side / "web.sock"))
            client.sendall(json.dumps(data).encode() + b"\n")
            result = json.loads(client.makefile("rb").readline())
        if result.get("error", "") != reject:
            raise AssertionError((side, op, result.get("error"), reject))
        assert isinstance(result, dict)
        return result

    def enable(side: str) -> None:
        """按两端各自的当前版本显式批准。

        :param side: 节点侧。
        """
        status = call(side, "status")
        assert not status["enabled"]
        call(side, "list", reject="disabled")
        call(
            side,
            "enable",
            version=notice()[0],
            digest="x",
            revision=status["revision"],
            reject="stale",
        )
        assert call(
            side,
            "enable",
            version=notice()[0],
            digest=notice()[1],
            revision=status["revision"],
        )["enabled"]

    def relation(side: str = "B") -> dict[str, Any]:
        """仅查询本次唯一配对。

        :param side: 查询端。
        """
        row = (call(side, "list")["relations"] or [{}])[0]
        assert isinstance(row, dict)
        return row

    def paired() -> bool:
        """双方均已完成授权和控制连接复核。"""
        return all(relation(side).get("connected") for side in "AB")

    for side in "AB":
        call(side, "readiness", shopId="shop_a", reject="disabled")
        enable(side)
    assert call("A", "readiness", shopId="shop_a") == {"available": True}
    assert call("A", "readiness", shopId="shop_b") == {"available": False}
    assert call("B", "readiness", shopId="shop_a") == {"available": False}
    call("A", "readiness", shopId="shop_a", owner="other", reject="forbidden")
    call("A", "list", owner="other", reject="forbidden")
    directory = call("A", "list")
    assert len(directory["sources"]) == 1 and not call("B", "list")["sources"]
    source = directory["sources"][0]["id"]
    assert directory["sources"][0]["shopId"] == "shop_a"
    call("A", "invite", source=source, reject="invalid")
    call("A", "invite", source=source, shopId="shop_b", reject="source_invalid")
    assert not call("A", "list")["pending"]
    invite = call("A", "invite", source=source, shopId="shop_a")
    assert invite["png"].startswith("iVBOR")
    call("B", "join", link=invite["link"])
    wait_for(
        lambda: all(call(s, "list")["pending"]["stage"] == "review" for s in "AB"),
        "双端核对",
    )
    left, right = [call(s, "list")["pending"] for s in "AB"]
    assert left["code"] == right["code"] and left["code"]
    call("B", "approve", id=right["id"], code="x", reject="denied")
    call("B", "approve", id=right["id"], code=left["code"])
    assert not relation()
    call("A", "approve", id=left["id"], code=right["code"])
    approved = time.time()
    wait_for(paired, "控制通道")
    print(
        "PASS invitation, dual consent, authorization, control",
        round(time.time() - approved, 3),
    )
    ref = relation()["id"]
    assert ref == relation("A")["id"]
    first = call("B", "summary", id=ref, epoch=1)
    assert (
        first["summary"]["state"] == "waiting" and first["summary"]["entries"] is None
    )
    print("PASS pre-approval data hidden")
    time.sleep(4)
    if os.getenv("SERVICE_WINDOW") == "1":
        first_second = int(approved) // 300 * 300
        end = first_second + 600
        print(
            "Awaiting first eligible window",
            time.strftime("%H:%M:%S", time.localtime(end)),
        )
        while time.time() < end + 0.3:
            time.sleep(0.5)
        subprocess.run(
            [
                python,
                "-B",
                "-c",
                "from pathlib import Path; from tests.sharing_fixture import seconds; import sys; seconds(Path(sys.argv[1]), int(sys.argv[2]), int(sys.argv[3]), entries=3)",
                str(traffic),
                str(first_second),
                str(end),
            ],
            cwd=BASE,
            check=True,
        )
    timings = []
    for _ in range(30):
        start = time.perf_counter()
        result = call("B", "summary", id=ref, epoch=1)
        timings.append((time.perf_counter() - start) * 1000)
        if os.getenv("SERVICE_WINDOW") == "1":
            assert (
                result["summary"]["entries"] == 3
                and result["summary"]["validMs"] == 300000
            )
        time.sleep(0.15)
    if os.getenv("SERVICE_WINDOW") == "1":
        assert sorted(timings)[28] <= 500, "完整摘要的复用查询 P95 超过 500 毫秒"
    print(
        "PASS 30 reads P50/P95/max ms",
        [round(sorted(timings)[i], 1) for i in (14, 28, 29)],
        "state",
        result["summary"]["state"],
    )
    begin = time.monotonic()
    call("A", "pause", id=ref, epoch=1)
    wait_for(lambda: relation().get("state") == "paused", "暂停", 2)
    print("PASS pause s", round(time.monotonic() - begin, 3))
    call("B", "summary", id=ref, epoch=1, reject="denied")
    call("A", "resume", id=ref, epoch=1, reject="stale")
    call("A", "resume", id=ref, epoch=2)
    wait_for(lambda: relation().get("epoch") == 3, "恢复")
    call("A", "disable")
    call("A", "list", reject="disabled")
    enable("A")
    assert relation("A")["state"] == "paused"
    wait_for(lambda: relation().get("epoch") == 4 and paired(), "停用再打开")
    call("B", "summary", id=ref, epoch=4, reject="denied")
    call("A", "renew", id=ref, epoch=4, reject="denied")
    call("A", "resume", id=ref, epoch=4)
    wait_for(lambda: relation().get("epoch") == 5, "逐项恢复")
    call("B", "disable")
    enable("B")
    assert relation()["state"] == "suspended"
    call("B", "resume", id=ref, epoch=5)
    wait_for(paired, "恢复接收")
    call("A", "remove", id=ref, epoch=5)
    assert not relation("A")
    call("B", "remove", id=ref, epoch=5)
    for side in "AB":
        assert not call(side, "disable")["enabled"]
    time.sleep(0.5)
    print("PASS disable, re-consent, no automatic grants, remove")


def main(root: Path) -> None:
    """创建授权清单和 P1 原生写入夹具，仅在隔离目录内工作。

    :param root: 脚本分配的临时目录。
    """
    python = os.environ["TRAFFIC_PYTHON"]
    traffic = root / "traffic"
    traffic.mkdir(mode=0o700)
    issuer = root / "issuer"
    ids = [
        Identity.load(root / side, issuer / "issuer.pub", "localhost") for side in "AB"
    ]
    values = [digest(item.peer.certificate) + "/" + digest(OWNER) for item in ids]
    issue(issuer / "issuer.key", values[0], values[1], root / "membership.bin")
    subprocess.run(
        [python, "-B", "-m", "tests.sharing_fixture", str(traffic)],
        cwd=BASE,
        check=True,
    )
    proc = subprocess.Popen(
        [
            python,
            "-B",
            "-m",
            "traffic.sharing",
            "--config",
            str(traffic / "traffic.json"),
            "--db",
            str(traffic / "traffic.sqlite"),
            "--access-db",
            str(traffic / "monitor.sqlite"),
            "--shops-db",
            str(traffic / "shops.sqlite"),
            "--origin",
            "https://a.test",
            "--socket",
            str(traffic / "summary.sock"),
            "--client-uid",
            str(os.getuid()),
        ],
        cwd=BASE,
    )
    try:
        wait_for(
            lambda: (
                all((root / s / "web.sock").exists() for s in "AB")
                and (traffic / "summary.sock").exists()
            ),
            "本机服务",
        )
        if script := os.getenv("BROWSER_TEST"):
            subprocess.run(
                ["bash", script, str(root)],
                check=True,
                env={**os.environ, "FEDERATION_TRAFFIC_BASE": str(BASE)},
            )
        else:
            run(root, traffic, python)
    finally:
        proc.terminate()
        proc.wait(5)


if __name__ == "__main__":
    path = Path(sys.argv[1])
    try:
        main(path)
    finally:
        (path / "done").touch()
