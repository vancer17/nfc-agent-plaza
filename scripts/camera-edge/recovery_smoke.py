"""米家换址离线验收。在独立回环网络内替换厂商和网络边界，保留真实双路解码、监督与文件提交。"""

import argparse
import asyncio
import json
import os
import socket
import tempfile
from collections.abc import AsyncIterator, Callable
from contextlib import ExitStack, asynccontextmanager
from pathlib import Path
from unittest.mock import patch

from camera_edge.config import (
    bind,
    binding,
    check_gateway,
    load_settings,
    read_private,
    revoke,
)
from camera_edge.network import PathCheck
from camera_edge.service import Service
from camera_edge.session import child as real_child
from camera_edge.sources import parse_source
from smoke import ensure, launch, listening, publish, wait_for

# 仅作同一设备换址的合成清单数据。工作进程只能收到测试回环地址。
_OLD = "192.168.50.24"
_NEW = "192.168.50.25"
_MAC = "02:00:00:00:00:25"
_URI = f"xiaomi://123:cn@{_NEW}?did=12345678&model=example.camera.test"


def inspect(address: str, mac: str, *, require_firewall: bool) -> PathCheck:
    """模拟已核对的两次管理员规则，允许已登记设备的初始地址和指定候选。"""
    if address not in (_OLD, _NEW) or mac != _MAC or not require_firewall:
        return PathCheck("firewall_mismatch")
    return PathCheck("ready", "match", "match")


def publishers(binary: Path, root: Path, stack: ExitStack) -> dict[str, str]:
    """创建独立 RTSP 上游和两张不同编码的动态色卡，退出时统一回收进程。"""
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    urls = {key: f"rtsp://127.0.0.1:{port}/{key}" for key in ("door", "area")}
    origin = root / "origin.yaml"
    origin.write_text(json.dumps({
        "app": {"modules": ["rtsp"]}, "rtsp": {"listen": f"127.0.0.1:{port}"},
        "streams": dict.fromkeys(urls, ""), "log": {"level": "error"},
    }))
    launch(stack, [str(binary), "-config", str(origin)])
    wait_for(lambda: listening(port), "回环上游未就绪", 5)
    for key, url in urls.items():
        publish(stack, key, url, False)
    return urls


async def until(check: Callable[[], bool], reason: str, seconds: int = 15) -> None:
    """轮询可观测状态时让出事件循环，避免阻塞正在验证的监督任务。"""
    try:
        async with asyncio.timeout(seconds):
            while not check():
                await asyncio.sleep(0.05)
    except TimeoutError:
        raise RuntimeError(reason) from None


async def verify(binary: Path, root: Path, stack: ExitStack) -> None:
    """核验候选提交时机、两路独立性、状态脱敏及撤销后的终态。"""
    urls = publishers(binary, root, stack)
    (root / "edge.json").write_text(json.dumps({"channels": [
        {"id": "door", "source_id": "camera-a", "recovery": {"mac": _MAC, "firewall": "cs2"}},
        {"id": "area", "source_id": "camera-b"},
    ]}))
    config = load_settings(root)
    expected = {"kind": "xiaomi", "owner_confirmed": True, "token": "V1:synthetic",
                "url": _URI + "&audio=0&subtype=sd&channel=2"}
    original = {**expected, "url": str(expected["url"]).replace(_NEW, _OLD)}
    path = binding(config, "door")
    for key, data in (("door", original), ("area", {"kind": "rtsp", "url": urls["area"]})):
        candidate = root / key
        candidate.write_text(json.dumps(data))
        bind(config, key, candidate, False)
    # 保留不监听的回环端口，以真实连接失败触发回退，避免端口被其它测试复用。
    closed = stack.enter_context(socket.socket())
    closed.bind(("127.0.0.1", 0))
    unavailable = f"rtsp://127.0.0.1:{closed.getsockname()[1]}/offline"
    moved, trial, retry = asyncio.Event(), asyncio.Event(), asyncio.Event()
    attempts: list[str] = []
    initial: asyncio.subprocess.Process | None = None

    def inventory(binary: Path, data: dict[str, object]) -> object:
        """在首路稳定后模拟同一设备改名和换址，清单中不含镜头参数。"""
        address = _NEW if moved.is_set() else _OLD
        return {"sources": [{"name": "新名称" if moved.is_set() else "旧名称",
                             "info": f"ip: {address}, mac: {_MAC}", "url": _URI.replace(_NEW, address)}]}

    @asynccontextmanager
    async def transport(data: dict[str, object]) -> AsyncIterator[asyncio.subprocess.Process]:
        """初始地址正常供帧，换址后依次使用闭合端口和真实 RTSP 色卡，验证回退与恢复。"""
        nonlocal initial
        source = data["source"]
        startup = False
        if isinstance(source, dict) and source.get("kind") == "xiaomi":
            startup = not attempts
            ensure(parse_source(source) == parse_source(original if startup else expected), "尝试使用非预期地址或镜头")
            attempts.append("original" if startup else "candidate")
            first_attempt = len(attempts) == 2
            if not startup:
                await (trial if first_attempt else retry).wait()
            data = {**data, "source": {"kind": "rtsp", "url": unavailable if first_attempt else urls["door"]}}
        else:
            ensure(source == {"kind": "rtsp", "url": urls["area"]}, "未知上游")
        async with real_child(data) as process:
            if startup:
                initial = process
            yield process

    stack.enter_context(patch("camera_edge.recovery.fetch_inventory", inventory))
    stack.enter_context(patch("camera_edge.recovery.inspect_path", inspect))
    # 在回环演练中加速清单过期与健康检查，保持实际查询合并和会话生命周期。
    stack.enter_context(patch("camera_edge.recovery.INVENTORY_TTL", 0.1))
    stack.enter_context(patch("camera_edge.recovery.RECHECK_SECONDS", 0.25))
    stack.enter_context(patch("camera_edge.session.child", transport))
    service = Service(config, binary)

    def frame(key: str) -> dict[str, object]:
        """读取本机订阅者可见的帧，检查来源和颜色标记，不留存像素。"""
        meta, pixels = service.query({"channel": key})
        if meta["ok"]:
            ensure(meta["channel_id"] == key and len(pixels) == 544 * 320 * 3, "帧契约损坏")
            delta = pixels[2] - pixels[0]
            ensure(delta > 100 if key == "door" else delta < -100, "两路串流")
        return meta

    task = asyncio.create_task(service.run())
    try:
        await until(lambda: bool(frame("door")["ok"] and frame("area")["ok"]), "初始流或对照路启动失败")
        control = frame("area")
        prior = frame("door")
        flow = service.channels["door"].recovery
        if flow is None or initial is None:
            raise RuntimeError("原始媒体会话未建立")
        moved.set()
        await until(lambda: flow.latest.changed and frame("door").get("cursor") != prior["cursor"]
                    and bool(frame("door")["ok"]), "未观察到健康流的清单变化")
        ensure(attempts == ["original"] and frame("door").get("epoch") == prior["epoch"]
               and read_private(path) == original and not flow.pending, "健康流受到清单变化影响")
        # 只终止本脚本创建的独立回环工作进程，迫使监督器走断流恢复路径。
        initial.terminate()
        await until(lambda: len(attempts) == 2, "断流未启动候选核验")
        ensure(read_private(path) == original and not frame("door")["ok"], "候选在有效帧前已提交")
        trial.set()
        await until(lambda: len(attempts) == 3, "候选无法解码后未重试", 30)
        recovery = service.channels["door"].status()["recovery"]
        ensure(isinstance(recovery, dict) and recovery["rollbacks"] == 1 and recovery["migrations"] == 0,
               "候选失败未回退")
        ensure(read_private(path) == original and not frame("door")["ok"], "失败候选覆盖了原绑定")
        retry.set()
        await until(lambda: bool(frame("door")["ok"]), "新地址供帧失败")
        first = frame("door")
        ensure(first["epoch"] != prior["epoch"], "换址后沿用了原始会话代次")
        ensure(parse_source(read_private(path)) == parse_source(expected), "换址未持久化或镜头参数丢失")
        await until(lambda: service.channels["door"].seq >= 6 and bool(frame("door")["ok"]),
                    "候选提交后未持续供帧")
        latest = frame("door")
        ensure(latest.get("epoch") == first["epoch"] and latest["cursor"] != first["cursor"], "提交后重复启动或停帧")
        recovery = service.channels["door"].status()["recovery"]
        ensure(isinstance(recovery, dict) and recovery["migrations"] == 1 and not recovery["pending"],
               "供帧成功后未确认迁移")
        status = json.dumps(service.query({"channel": ""})[0])
        ensure(not any(term in status for term in (_OLD, _NEW, _MAC, "V1:synthetic", "xiaomi://", "rtsp://")),
               "公开状态包含私有来源")
        revoke(config, "door")
        await until(lambda: service.channels["door"].state == "unbound", "撤销未完成")
        baseline = service.channels["area"].seq
        await until(lambda: service.channels["area"].seq >= baseline + 5 and bool(frame("area")["ok"]),
                    "撤销后对照路未持续供帧")
        ensure(not path.exists() and not frame("door")["ok"]
               and attempts == ["original", "candidate", "candidate"], "自动恢复重复绑定或撤销失效")
        other = frame("area")
        ensure(other.get("epoch") == control["epoch"] and other["cursor"] != control["cursor"], "对照路被重置或停帧")
    finally:
        service.stop.set()
        await asyncio.wait_for(task, 10)
    print("双路回环健康观察、断流换址切代、失败回退、首帧提交、对照路连续供帧、脱敏和撤销通过")


def main() -> None:
    """只允许使用固定网关和回环网络，临时目录与系统配置隔离。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    ensure({name for _, name in socket.if_nameindex()} == {"lo"}, "请在独立回环命名空间运行")
    check_gateway(args.gateway)
    with tempfile.TemporaryDirectory(prefix="edge-recovery-") as root, ExitStack() as stack:
        stack.enter_context(patch.dict(os.environ, HOME=root, XDG_RUNTIME_DIR=root))
        asyncio.run(verify(args.gateway.absolute(), Path(root), stack))


if __name__ == "__main__":
    main()
