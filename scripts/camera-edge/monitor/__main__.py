"""监控适配进程的 Linux 入口。控制与信令只监听私有 Unix 套接字，WebRTC 按需协商局域网媒体。"""

import argparse
import asyncio
import logging
import os
import signal
import socket
import stat
import struct
from collections.abc import Iterator
from contextlib import AsyncExitStack, contextmanager
from pathlib import Path

import cv2

from camera_edge.config import private_dir
from traffic.config import load_plan
from traffic.maintenance import camera_access

from .access import Access
from .bridge import Bridge, failure
from .rtc_udp import media_loop_factory

_LOG = logging.getLogger(__name__)
_LIMIT = 8  # 有界并发，限制工作台慢连接和同时提交的 CPU 任务数量。


@contextmanager
def _bind(path: Path, uid: int) -> Iterator[socket.socket]:
    """自用时要求独占目录，跨账号时仅允许受控组穿行，按本机账号核验每次连接。"""
    info = path.parent.lstat()
    shared = uid != os.getuid()
    if shared:
        if (uid <= 0 or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid()
                or info.st_mode & 0o777 != 0o710 or info.st_gid not in {*os.getgroups(), os.getgid()}):
            raise PermissionError("跨账号的套接字需独立的 0710 共享组目录和非特权 Web 账号")
    else:
        private_dir(path.parent)
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as listener:
        listener.bind(str(path))
        original = path.lstat()
        try:
            if shared:
                os.chown(path, -1, info.st_gid)
            path.chmod(0o660 if shared else 0o600)
            listener.listen(_LIMIT)
            listener.setblocking(False)
            yield listener
        finally:
            if path.is_socket() and os.path.samestat(path.lstat(), original):
                path.unlink()


async def serve(bridge: Bridge, listener: socket.socket, uid: int, stream: socket.socket | None = None,
                access: Access | None = None) -> bool:
    """为本轮计划接收短请求，定时释放过期缓存，授权变化即结束服务。"""
    stopped = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, stopped.set)
    active = 0
    closing = False

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """SO_PEERCRED 在读取请求前校验，限制数据量和时间，工作线程中执行编解码与统计查询。"""
        nonlocal active
        active += 1
        try:
            peer = writer.get_extra_info("socket")
            _, client_uid, _ = struct.unpack("iII", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if active > _LIMIT or client_uid != uid or closing or stopped.is_set():
                return
            line = await asyncio.wait_for(reader.readline(), .5)
            if not line.endswith(b"\n"):
                return
            line, reply = await access.dispatch(line) if access else (line, None)
            if reply is None:
                reply = await asyncio.to_thread(bridge.respond, line)
            if closing or stopped.is_set() or not bridge.authorized():
                reply = failure("denied")
            writer.write(reply.wire())
            await asyncio.wait_for(writer.drain(), .5)
        except (ValueError, OSError):
            writer.transport.abort()
        finally:
            active -= 1
            writer.close()

    async with AsyncExitStack() as stack:
        gateway = None
        if access and stream:
            from websockets.asyncio.server import unix_serve

            from .live import Gateway
            for name in ("aiortc", "aioice", "websockets"):
                logging.getLogger(name).setLevel(logging.CRITICAL)
            gateway = Gateway(access)
            await stack.enter_async_context(unix_serve(
                gateway.handle, sock=stream, origins=[access.origin], max_size=32768, max_queue=4,
                compression=None, open_timeout=3, close_timeout=.3, ping_interval=10, ping_timeout=5,
                server_header=None,
            ))
            stack.push_async_callback(gateway.close)
        await stack.enter_async_context(await asyncio.start_unix_server(handle, sock=listener, limit=2048,
                                                                       backlog=_LIMIT))
        if bridge.install is None:
            _LOG.info("本机监控就绪，准入通道数 %d", len(bridge.views))
        else:
            _LOG.info("单路维护取景就绪，结束后须提升机位修订并在本机复核")
        while not stopped.is_set() and bridge.authorized():
            for view in bridge.views.values():
                view.expire()
            if gateway:
                await gateway.poll()
            await asyncio.sleep(.25)
        closing = True
    if not stopped.is_set() and bridge.recovering():
        _LOG.warning("检测到校时，已断开预览，等待时间稳定后复核长期计划")
        while not stopped.is_set() and bridge.recovering():
            if bridge.resume():
                return True
            await asyncio.sleep(.25)
    _LOG.info("本机监控停止，需重新授权后再次启动")
    return False


def main() -> None:
    """统一装配本地资源，默认共享客流私有计划，但预览必须另行逐路批准。"""
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    runtime = Path(os.environ.get("XDG_RUNTIME_DIR", f"/run/user/{os.getuid()}"))
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, default=Path.home() / ".config/nfc-camera-edge/traffic.json")
    parser.add_argument("--runtime", type=Path, default=runtime / "nfc-camera-edge")
    parser.add_argument("--db", type=Path, default=Path.home() / ".local/state/nfc-camera-traffic/traffic.sqlite")
    parser.add_argument("--socket", type=Path)
    parser.add_argument("--stream-socket", type=Path, help="同账号反向代理专用的控制和媒体接口")
    parser.add_argument("--access-dir", type=Path, help="工作台独占的配对库目录，仅只读核验")
    parser.add_argument("--origin", help="工作台同源入口")
    parser.add_argument("--rtc-udp-ports", help="仅绑定工作台内网 IPv4，指定 WebRTC 媒体端口段，如 25600-25615")
    parser.add_argument("--offline-heat", action="store_true", help="仅限离线对账，从历史库读取旧统计桶")
    parser.add_argument("--web-uid", type=int, default=os.getuid())
    parser.add_argument("--allow-channel", action="append", required=True, help="逐路确认预览权限和当前遮挡范围")
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--install", action="store_true", help="独占单路取景，暂停整计划普通预览与实时分析")
    modes.add_argument("--approve-revision", type=int, help="人工核查遮挡、画幅及分析规则后确认机位新修订")
    args = parser.parse_args()
    try:
        if any((args.stream_socket, args.access_dir, args.origin, args.rtc_udp_ports is not None)) and (
                not all((args.stream_socket, args.access_dir, args.origin)) or args.install
                or args.offline_heat or args.approve_revision is not None or args.web_uid != os.getuid()):
            parser.error("流式预览仅用于同账号普通监控，须同时指定实时套接字、配对目录与可信入口")
        loop_factory = None
        if args.rtc_udp_ports is not None:
            try:
                loop_factory = media_loop_factory(args.origin, args.rtc_udp_ports)
            except ValueError:
                parser.error("固定 WebRTC 端口需要 HTTPS 内网 IPv4 入口和最多 64 个连续非特权端口")
        if args.approve_revision is not None:
            if args.socket or len(args.allow_channel) != 1:
                parser.error("复核时须指定单路通道且不启动预览")
            with camera_access(args.runtime, args.config, load_plan(args.config),
                               task=args.allow_channel[0], approval=args.approve_revision):
                _LOG.info("维护机位已核准，修订 %d", args.approve_revision)
            return
        if not args.socket:
            parser.error("预览须指定本机 --socket")
        cv2.setNumThreads(1)
        bridge = Bridge(args.config, args.runtime, args.db, args.allow_channel, install=args.install)
        bridge.offline_heat = args.offline_heat
        with camera_access(bridge.runtime, bridge.config, bridge.plan, task=bridge.install):
            while bridge.authorized():
                # 整个恢复期保留机位互斥锁，每轮重新创建套接字、配对读取器和受限媒体事件循环。
                with _bind(args.socket, args.web_uid) as listener:
                    if args.stream_socket:
                        access = Access(bridge, args.socket, args.access_dir, args.origin)
                        with _bind(args.stream_socket, args.web_uid) as stream:
                            restart = asyncio.run(serve(bridge, listener, args.web_uid, stream, access),
                                                  loop_factory=loop_factory)
                    else:
                        restart = asyncio.run(serve(bridge, listener, args.web_uid))
                if not restart:
                    break
    except BlockingIOError:
        parser.error("机位使用中，维护取景与普通监控、实时分析不能同时运行")
    except PermissionError:
        parser.error("未获授权，请核对通道、授权时段、目录权限及维护后机位修订复核状态")
    except (OSError, TypeError, ValueError, RecursionError):
        parser.error("无法启动，请核对本机授权时段、通道、专用目录权限和套接字占用")


if __name__ == "__main__":
    main()
