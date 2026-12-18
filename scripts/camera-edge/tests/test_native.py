"""P0 原画幅分支的离线测试。合成图经真实描述符移交、原帧发送线程和异步客户端，不读取实际视频。"""

import asyncio
import json
import socket
import sys
import time
import unittest
from collections.abc import AsyncIterator
from contextlib import ExitStack, aclosing, asynccontextmanager, suppress
from fractions import Fraction
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

import av

from camera_edge.client import NativeFrame, native_frames
from camera_edge.config import Channel, Settings, private_dir
from camera_edge.native import NativeTap, i420
from camera_edge.service import Service


def _image(key: str, size: tuple[int, int]) -> av.VideoFrame:
    """P0 的单独运行时使用色卡，安装了客流工具时与监控台离线场景使用相同参照物。"""
    if find_spec("trackers") is not None:
        from tests.test_traffic_monitor import _image as room
        image = av.VideoFrame(544, 320, "bgr24")
        image.planes[0].update(room(key))
        return image.reformat(width=size[0], height=size[1], format="yuv420p", threads=1)
    image = av.VideoFrame(*size, "yuv420p")
    for plane, value in zip(image.planes, (90 if key == "a" else 165, 100, 156), strict=True):
        plane.update(bytes([value]) * plane.buffer_size)
    return image


@asynccontextmanager
async def native_fixture(root: Path, channels: tuple[str, ...] = ("a", "b"), fps: int = 20,
                         size: tuple[int, int] = (1280, 720)) -> AsyncIterator[Service]:
    """只在私有临时目录建立原画幅套接字，可与独立的抽帧替身并行，不得覆盖任何既有服务。"""
    private_dir(root)
    path = root / "native.sock"
    if path.exists() or path.is_symlink():
        raise FileExistsError("不能覆盖现有原画幅服务")
    epochs = {"a": "only", "b": "second", "c": "third", "d": "fourth"}
    rows = {k: Channel(k, "source-" + k, 5, False, False) for k in channels}
    service = Service(Settings(root, rows, None), Path("unused"))
    images = {key: _image(key, size) for key in channels}
    with ExitStack() as stack:
        taps = {}
        for key, session in service.channels.items():
            control, output = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
            stack.enter_context(control)
            stack.enter_context(output)
            control.setblocking(False)
            session.native_control = control
            session.epoch = epochs.get(key, key)
            session.state = "online"
            tap = NativeTap(output, key, rows[key].source_id, session.epoch)
            taps[key] = tap
            stack.callback(tap.close)

        async def deliver() -> None:
            """以独立源时钟交付各路合成画面，事件循环调度延误时跳过旧帧。"""
            prior = 0
            while True:
                tick = time.monotonic_ns() * fps // 1_000_000_000
                if tick != prior:
                    prior = tick
                    for key, tap in taps.items():
                        image = images[key]
                        now = time.monotonic_ns()
                        image.opaque = now
                        source = service.channels[key]
                        if source.state == "online":
                            source.latest = ({"source_width": size[0], "source_height": size[1],
                                              "epoch": source.epoch, "recv_mono_ns": now}, b"")
                            tap.offer(image, tick * 90_000 // fps, Fraction(1, 90_000))
                await asyncio.sleep(max(.001, (tick + 1) / fps - time.monotonic()))

        async with service.native_listener(root):
            task = asyncio.create_task(deliver())
            try:
                await asyncio.sleep(0)
                yield service
            finally:
                task.cancel()
                with suppress(asyncio.CancelledError):
                    await task


async def _run(path: Path) -> None:
    """为手动离线联调提供双路媒体源，停止后回收本机套接字。"""
    async with native_fixture(path):
        await asyncio.Event().wait()


class NativeTest(unittest.IsolatedAsyncioTestCase):
    """本机原画幅的身份、节奏、过载及断开行为。"""

    async def test_steady(self) -> None:
        """真实 Unix 套接字交付独立序号、原尺寸紧凑 I420 及单调的源时间，主动关闭后可重新订阅。"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            async with native_fixture(root) as service:
                self.assertEqual((root / "native.sock").stat().st_mode & 0o777, 0o600)
                async with aclosing(native_frames(root, "a", "source-a", (1280, 720))) as frames:
                    first, second = await anext(frames), await anext(frames)
                    self.assertEqual((first.width, first.height, first.epoch), (1280, 720, "only"))
                    self.assertEqual(len(first.pixels), 1280 * 720 * 3 // 2)
                    self.assertLess(first.age_ms, 1000)
                    self.assertLess(first.seq, second.seq)
                    self.assertEqual(first.time_base, Fraction(1, 90000))
                    self.assertGreaterEqual((second.pts - first.pts) * first.time_base, Fraction(1, 20))
                    self.assertEqual(service.channels["a"].seq, 0)
                await asyncio.sleep(.025)
                async with aclosing(native_frames(root, "a", "source-a", (1280, 720))) as frames:
                    self.assertGreater((await anext(frames)).seq, second.seq)
            self.assertFalse((root / "native.sock").exists())

    def test_padded_planes(self) -> None:
        """非对齐行只保留真实像素，平面紧密按 Y、U、V 排列。"""
        image = av.VideoFrame(850, 478, "yuv420p")
        for plane, value in zip(image.planes, (72, 100, 140), strict=True):
            row = bytes([value]) * plane.width + bytes([255]) * (plane.line_size - plane.width)
            plane.update(row * plane.height)
        area = image.width * image.height
        self.assertEqual(i420(image), b"H" * area + b"d" * (area // 4) + b"\x8c" * (area // 4))
        with self.assertRaises(ValueError):
            i420(av.VideoFrame(17, 32))

    async def test_exclusive_and_revoked(self) -> None:
        """拒绝错误身份和画幅；被占用的通道不挤走当前读者；撤销后立即关闭订阅。"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            async with native_fixture(root) as service:
                size = (1280, 720)
                for channel, source, shape in (("z", "source-z", size), ("a", "source-b", size),
                                                ("a", "source-a", (848, 480))):
                    with self.assertRaises(OSError):
                        await anext(native_frames(root, channel, source, shape))
                async with (aclosing(native_frames(root, "a", "source-a", size)) as first,
                            aclosing(native_frames(root, "b", "source-b", size)) as other):
                    frame = await anext(first)
                    with self.assertRaises(OSError):
                        await anext(native_frames(root, "a", "source-a", size))
                    self.assertEqual((await anext(other)).epoch, "second")
                    self.assertGreater((await anext(first)).seq, frame.seq)
                    service.channels["a"].clear_binding("revoked")
                    with self.assertRaises(OSError):
                        await anext(first)
                    self.assertEqual((await anext(other)).epoch, "second")
                    with self.assertRaises(OSError):
                        await anext(native_frames(root, "a", "source-a", size))

    async def test_budget(self) -> None:
        """负载升级先按源时间减频，再停止原画幅，原有分析代次和目标帧率不受订阅影响。"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            async with native_fixture(root) as service:
                session = service.channels["a"]
                async with aclosing(native_frames(root, "a", "source-a", (1280, 720))) as frames:
                    await anext(frames)
                    service.budget.level = 1
                    session.native_budget()
                    low, later = await anext(frames), await anext(frames)
                    self.assertGreaterEqual((later.pts - low.pts) * later.time_base, Fraction(1, 10))
                    service.budget.level = 2
                    session.native_budget()
                    with self.assertRaises(OSError):
                        await anext(frames)
                self.assertEqual((session.epoch, session.effective), ("only", 5))
                with self.assertRaises(OSError):
                    await anext(native_frames(root, "a", "source-a", (1280, 720)))

    async def test_slow_reader(self) -> None:
        """停止读取会触发发送超时，释放本路席位，另一通道仍能正常交付。"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            async with native_fixture(root):
                reader, writer = await asyncio.open_unix_connection(root / "native.sock", limit=1024)
                try:
                    writer.write(b'{"channel":"a","source":"source-a","width":1280,"height":720}\n')
                    self.assertEqual(json.loads(await asyncio.wait_for(reader.readline(), 1))["format"], "yuv420p")
                    async with aclosing(native_frames(root, "b", "source-b", (1280, 720))) as other:
                        self.assertEqual((await anext(other)).epoch, "second")
                    await asyncio.sleep(.5)
                    async with aclosing(native_frames(root, "a", "source-a", (1280, 720))) as recovered:
                        self.assertEqual((await anext(recovered)).epoch, "only")
                finally:
                    writer.close()

    async def test_client_discontinuity(self) -> None:
        """只接收配置中的帧，拒绝过期、重放、时钟倒退和跨代拼接。"""
        with TemporaryDirectory() as tmp:
            root = Path(tmp)
            path = root / "native.sock"
            cases = iter([("old", 2, 20, 2), ("other", 2, 20, 0), ("old", 1, 20, 0), ("old", 2, 10, 0)])

            async def invalid(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
                """构造仅一帧有效的同账号测试服务，不加载任何生产配置。"""
                await reader.readline()
                epoch, seq, pts, age = next(cases)
                for generation, n, timestamp, seconds in (("old", 1, 10, 0), (epoch, seq, pts, age)):
                    now = time.monotonic_ns() - seconds * 1_000_000_000
                    frame = NativeFrame("a", "source-a", generation, n, timestamp, Fraction(1, 100),
                                        now, now, 16, 16, bytes(384))
                    writer.write(frame.header() + frame.pixels)
                writer.close()

            async with await asyncio.start_unix_server(invalid, path=path):
                path.chmod(0o600)
                for _ in range(4):
                    async with aclosing(native_frames(root, "a", "source-a", (16, 16))) as frames:
                        self.assertEqual((await anext(frames)).seq, 1)
                        with self.assertRaises(OSError):
                            await anext(frames)


if __name__ == "__main__":
    if len(sys.argv) == 3 and sys.argv[1] == "--fixture":
        with suppress(KeyboardInterrupt):
            asyncio.run(_run(Path(sys.argv[2])))
    else:
        unittest.main()
