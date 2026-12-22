"""门店边缘服务的双路黑盒验收。必须在只有回环网卡的独立 Linux 网络命名空间运行。"""

import argparse
import asyncio
import json
import os
import signal
import socket
import subprocess as sp
import sys
import tempfile
import time
from collections.abc import Callable
from contextlib import ExitStack, aclosing
from pathlib import Path

from camera_edge import DETAIL_SIZE, sample_frames
from camera_edge.client import native_frames, request
from camera_edge.config import Settings, bind, binding, check_gateway, load_settings
from camera_edge.observe import observe


def ensure(ok: bool, reason: str) -> None:
    """任何验收门槛失败都返回非零退出码，不输出媒体地址。"""
    if not ok:
        raise RuntimeError(reason)


def wait_for(check: Callable[[], bool], reason: str, seconds: int = 25) -> None:
    """有界等待异步状态变化，允许进程启动时套接字尚未创建。"""
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        try:
            if check():
                return
        except OSError:
            pass
        time.sleep(0.1)
    raise RuntimeError(reason)


def stop(process: sp.Popen[bytes]) -> None:
    """即使某个断言失败也回收本次创建的进程。"""
    process.terminate()
    try:
        process.wait(6)
    except sp.TimeoutExpired:
        process.kill()
        process.wait()
        raise


def launch(stack: ExitStack, args: list[str]) -> sp.Popen[bytes]:
    """登记子进程的退出清理，禁用交互式输入。"""
    process = sp.Popen(args, stdin=sp.DEVNULL, stdout=sp.DEVNULL)
    stack.callback(stop, process)
    return process


def publish(stack: ExitStack, key: str, url: str, dual_hevc: bool) -> sp.Popen[bytes]:
    """构造两个有不同颜色标记、编码和时钟的无音轨合成摄像头。"""
    color = "red" if key == "door" else "blue"
    if key == "door" or dual_hevc:
        codec = ["-c:v", "libx265", "-x265-params", "pools=1:frame-threads=2:log-level=error"]
    else:
        codec = ["-c:v", "libx264"]
    return launch(stack, [
        "ffmpeg", "-nostdin", "-loglevel", "error", "-re", "-f", "lavfi", "-i",
        f"testsrc2=size=640x360:rate=10,drawbox=x=0:y=0:w=80:h=80:color={color}:t=fill",
        *codec, "-threads", "2", "-preset", "ultrafast", "-g", "10", "-bf", "0", "-an",
        "-rtsp_transport", "tcp", "-f", "rtsp", url,
    ])


def listening(port: int) -> bool:
    """只探测本测试自己启动的回环端口。"""
    with socket.create_connection(("127.0.0.1", port), timeout=0.3):
        return True


async def verify_native(runtime: Path, config: Settings) -> None:
    """在独立进程真实解码两路，验证原画幅帧率、标记、代次和原有分析序号互不干扰。"""
    async def sample(key: str) -> None:
        """抽查十帧源流和五帧分析的同一时段，跨代、缩图冒充和混路均不允许。"""
        channel = config.channels[key]
        async with aclosing(native_frames(runtime, key, channel.source_id, (640, 360))) as frames:
            first = await anext(frames)
            before, _ = await asyncio.to_thread(request, runtime, key)
            detail_seen = False
            for _ in range(14):
                frame = await anext(frames)
                offset = frame.width * frame.height
                hue = frame.pixels[offset * 5 // 4] - frame.pixels[offset]
                ensure(hue > 80 if key == "door" else hue < -80, "原画幅通道标记不符")
                meta, image = await asyncio.to_thread(request, runtime, key, detail=True)
                if meta.get("ok"):
                    ensure((meta["width"], meta["height"]) == DETAIL_SIZE and meta["epoch"] == first.epoch,
                           "细节快照画幅或代次失效")
                    ensure(len(image) == DETAIL_SIZE[0] * DETAIL_SIZE[1] * 3, "细节快照长度不符")
                    delta = image[2] - image[0]
                    ensure(delta > 100 if key == "door" else delta < -100, "细节快照通道串流")
                    detail_seen = True
            ensure(detail_seen, "并发原画幅期间没有得到细节快照")
            after, _ = await asyncio.to_thread(request, runtime, key)
            elapsed = float((frame.pts - first.pts) * frame.time_base)
            delta = int(str(after["seq"])) - int(str(before["seq"]))
            ensure(first.epoch == before["epoch"] == after["epoch"], "原画幅与分析代次不一致")
            ensure(1.25 < elapsed < 1.9 and abs(delta - elapsed * channel.fps) <= 2, "原画幅或分析频率异常")

    async def analysis(key: str) -> None:
        """在原画幅媒体并行工作时检验源尺寸与常规抽样，拒绝混路和跨代。

        :param key: 本次验证的机位。
        :returns: 无。
        """
        channel = config.channels[key]
        scope = (runtime, key, channel.source_id, (640, 360))
        async with (aclosing(sample_frames(*scope, native=True)) as original,
                    aclosing(sample_frames(*scope)) as normal):
            # 原尺寸订阅按需启动，首个样本允许落后常规订阅。
            (first, _), (low, _) = await asyncio.gather(anext(original), anext(normal))
            for _index in range(5):
                high, pixels = await anext(original)
                while int(str(low["seq"])) < int(str(high["seq"])):
                    low, _ = await anext(normal)
                ensure(all(low[k] == high[k] for k in ("epoch", "cursor", "pts", "time_base", "recv_mono_ns")),
                       "两种订阅未共享同一时间轴")
                ensure(high["epoch"] == first["epoch"] and len(pixels) == 640 * 360 * 3, "源尺寸订阅无效")
                delta = pixels[2] - pixels[0]
                ensure(delta > 100 if key == "door" else delta < -100, "源尺寸订阅串流")

    async with asyncio.timeout(8):
        await asyncio.gather(*(job(key) for key in config.channels for job in (sample, analysis)))


def smoke(binary: Path, root: Path, stack: ExitStack, seconds: int, dual_hevc: bool) -> None:
    """同时验证双路、重复读取、慢订阅、断流恢复、撤销、重新授权和独立观察。"""
    runtime = root / "run"
    home = root / "config"
    home.mkdir()
    keys = ("door", "area")
    (home / "edge.json").write_bytes(Path("example.json").read_bytes())
    config = load_settings(home)
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    origin = root / "origin.yaml"
    origin.write_text(json.dumps({
        "app": {"modules": ["rtsp"]}, "rtsp": {"listen": f"127.0.0.1:{port}"},
        "streams": {key: "" for key in keys}, "log": {"level": "error"},
    }))
    launch(stack, [str(binary), "-config", str(origin)])
    wait_for(lambda: listening(port), "回环上游未就绪", 5)
    urls = {key: f"rtsp://127.0.0.1:{port}/{key}" for key in keys}
    streams = {key: publish(stack, key, url, dual_hevc) for key, url in urls.items()}
    for key in keys:
        candidate = root / key
        candidate.write_text(json.dumps({"kind": "rtsp", "url": urls[key]}))
        bind(config, key, candidate, False)
    daemon = launch(stack, [
        sys.executable, "-m", "camera_edge", "--gateway", str(binary),
        "--home", str(home), "--runtime", str(runtime), "serve",
    ])

    def current(key: str) -> dict[str, object]:
        """只检查公开帧契约和已知测试标记，画面不持久化。"""
        meta, image = request(runtime, key)
        if meta["ok"]:
            ensure(len(image) == 544 * 320 * 3 and meta["channel_id"] == key, "帧契约损坏")
            delta = image[2] - image[0]
            ensure(delta > 100 if key == "door" else delta < -100, "检测到串流")
        return meta

    def available() -> bool:
        """要求两个通道同时交付有效帧。"""
        return all(bool(current(key)["ok"]) for key in keys)

    wait_for(available, "双路连接失败")
    asyncio.run(verify_native(runtime, config))
    initial = {key: current(key) for key in keys}
    time.sleep(1)
    for key in keys:
        meta = current(key)
        ensure(int(str(meta["seq"])) - int(str(initial[key]["seq"])) > 1, "订阅者积压历史帧")
    stop(streams["door"])
    wait_for(lambda: not current("door")["ok"], "断流仍交付过期帧")
    ensure(current("area")["epoch"] == initial["area"]["epoch"], "对照路被重置")
    publish(stack, "door", urls["door"], dual_hevc)
    wait_for(available, "断流恢复失败", 30)
    recovered = current("door")["epoch"]
    ensure(recovered != initial["door"]["epoch"], "重连未切代")
    binding(config, "door").unlink()
    wait_for(lambda: not current("door")["ok"], "撤销后仍交帧", 3)
    time.sleep(1)
    ensure(not current("door")["ok"], "撤销后自动重绑")

    def workers() -> set[int]:
        """仅列举本次隔离测试内监督进程的直接子进程。"""
        path = Path(f"/proc/{daemon.pid}/task/{daemon.pid}/children")
        return {int(pid) for pid in path.read_text().split()}

    wait_for(lambda: len(workers()) == 1, "旧工作进程未退出", 5)
    surviving = workers()
    bind(config, "door", root / "door", False)
    wait_for(available, "重新登记失败")
    ensure(current("door")["epoch"] != recovered, "新授权交付旧代数据")
    ensure(current("area")["epoch"] == initial["area"]["epoch"], "单路故障影响对照路")
    # 仅中断刚刚创建的测试进程，确认监督服务能重建该路且不重启对照路。
    rebound = current("door")["epoch"]
    victim, = workers() - surviving
    fd = os.pidfd_open(victim)
    try:
        ensure(workers() == surviving | {victim}, "工作进程变化，放弃故障注入")
        signal.pidfd_send_signal(fd, signal.SIGKILL)
    finally:
        os.close(fd)
    wait_for(lambda: available() and current("door").get("epoch") not in (None, rebound),
             "工作进程退出后无法恢复", 30)
    ensure(current("area")["epoch"] == initial["area"]["epoch"], "进程崩溃影响对照路")
    status = json.dumps(request(runtime)[0])
    ensure("rtsp://" not in status and "127.0.0.1" not in status, "状态泄漏地址")
    report = observe(runtime, {k: c.fps for k, c in config.channels.items()}, seconds,
                     sources={k: c.source_id for k, c in config.channels.items()})
    print(json.dumps(report, ensure_ascii=False))
    ensure(report["passed"] is True, "固定窗口供帧验收未达标")
    stop(daemon)
    ensure(daemon.returncode == 0 and not (runtime / "edge.sock").exists()
           and not (runtime / "native.sock").exists(), "服务退出不完整")


def main() -> None:
    """检查隔离前提和发行文件后，在临时目录运行整条采集链。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", type=Path)
    parser.add_argument("--seconds", type=int, default=6)
    parser.add_argument("--dual-hevc", action="store_true", help="两路均使用 H.265")
    args = parser.parse_args()
    os.umask(0o077)
    ensure({name for _, name in socket.if_nameindex()} == {"lo"}, "请在独立回环命名空间运行")
    check_gateway(args.gateway)
    with tempfile.TemporaryDirectory(prefix="edge-") as root, ExitStack() as stack:
        smoke(args.gateway.absolute(), Path(root), stack, args.seconds, args.dual_hevc)


if __name__ == "__main__":
    main()
