"""本机标定服务。独立于普通监控桥运行，校验固定机位并推送受权阶段变化，发布进度持久化在边缘。"""

import argparse
import asyncio
import base64
import json
import logging
import os
import re
import secrets
import signal
import socket
import sqlite3
import struct
import threading
import time
from contextlib import ExitStack
from pathlib import Path

import cv2

from camera_edge import bind_local, private_dir, watch_directory

from .calibration_access import Assignment, Authority
from .calibration_events import watch_access, watch_epoch
from .calibration_frames import Freeze, binding, generation, masked_frame
from .calibration_plan import Document, Snapshot, geometry, snapshot
from .calibration_publish import Publisher, Services
from .live import read_live_heat
from .sharing_store import unique_fields

_LOG = logging.getLogger("traffic.calibration")
_FRAME_SECONDS = 900  # 同一定格仅在本进程内短时有效，不把图片写入任务或日志。
_LIMIT = 8  # 短请求和订阅分别限流，慢读者不占用发布席位。
_HEARTBEAT = 15  # 空行保活间隔，单位秒，不访问任何仓储。


def _field(data: Document, name: str) -> str:
    """任务接口只接受不带路径、口令及设备信息的内部定位标识。"""
    value = data.get(name)
    if not isinstance(value, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", value):
        raise PermissionError
    return value


def _problem(status: int, error: str) -> Document:
    """仅回传预定义的故障信息。"""
    return {"status": status, "error": error}


class Controller:
    """签发内存定格依据，执行授权复核，将合法发布请求交给独立调度器。"""

    def __init__(self, config: Path, runtime: Path, db: Path, state: Path, authority: Authority,
                 *, services: Services | None = None) -> None:
        """由命令行入口装配固定的计划、进度、私有状态目录和授权仓储。"""
        self.config, self.runtime, self.authority = config, runtime, authority
        self.publisher = Publisher(config, runtime, db, state, self.verify, services=services)
        self._lock = threading.Lock()
        self._frames: dict[str, Freeze] = {}

    def _authorize(self, query: Document) -> tuple[Snapshot, Assignment]:
        """每轮重新读取计划、现行门店归属和独立工程任务。"""
        snap = snapshot(self.config)
        return snap, self.authority.read(_field(query, "task"), _field(query, "session"), snap.plan)

    def verify(self, context: Document, stage: str) -> bool:
        """预约执行时再次复核，停桥后仅依赖 P0。恢复后必须读取新版本的已遮挡帧。

        :param context: 入队时在本机冻结的非秘密版本依据及任务编号。
        :param stage: 调度器的预检、锁定或读回阶段。
        :returns: 只有真实来源、修订及授权全部相符才允许继续。
        """
        try:
            if stage in {"running", "heat"}:
                snap = snapshot(self.config)
                key = _field(context, "channel")
                if snap.plan.channels[key].version != context["publishedVersion"]:
                    return False
                if stage == "heat":
                    heat = read_live_heat(self.runtime, snap.plan, key, _field(context, "epoch"), "dwell", "5m")
                    return heat["coverage"] > 0 and snap.plan.start <= heat["start"] < heat["end"]
                cursor, _ = masked_frame(self.authority.bridge, snap.plan, key, False)
                return cursor.split(".")[0] == context["epoch"]
            snap, grant = self._authorize(context)
            if (stage not in {"preflight", "locked"} or not grant.can_apply(context)
                    or grant.user != context["user"] or grant.channel != context["channel"]
                    or binding(self.config, snap, grant)[0] != context["base"]):
                return False
            return generation(self.runtime, snap.plan, grant.channel) == context["epoch"]
        except (OSError, ValueError, KeyError, TypeError, sqlite3.Error):
            return False

    def _freeze(self, data: Document, snap: Snapshot, grant: Assignment, base: str) -> Document:
        """取图前后各检查一次授权与机位，浏览器无法用实时轮询序号替换定格。"""
        key = grant.channel
        rollback = None if grant.moved else self.publisher.rollback(key, device=binding(self.config, snap, grant)[1])
        cursor, jpeg = masked_frame(self.authority.bridge, snap.plan, key, grant.moved)
        current, actor = self._authorize(data)
        if (actor != grant or binding(self.config, current, actor)[0] != base
                or generation(self.runtime, current.plan, key) != cursor.split(".")[0]):
            raise FileExistsError
        token = secrets.token_urlsafe(24)
        with self._lock:
            now = time.monotonic()
            self._frames = {k: item for k, item in self._frames.items() if item.expires > now}
            while len(self._frames) >= 128:
                self._frames.pop(next(iter(self._frames)))
            self._frames[token] = Freeze(_field(data, "task"), _field(data, "session"), base, cursor,
                                         now + _FRAME_SECONDS)
        channel = snap.plan.channels[key]
        drawing = geometry(snap.row(key))
        if grant.moved:
            drawing["position_regions"] = []  # 移机后的旧位置依据不能作为新定格的核准结果。
        return {"base": base, "revision": channel.revision, "version": channel.version,
                "label": channel.label, "canPublish": grant.can_publish,
                "width": channel.size[0], "height": channel.size[1], "frameRef": token,
                "jpeg": base64.b64encode(jpeg).decode("ascii"), "geometry": drawing,
                "rollback": rollback}

    def _operation(self, data: Document, snap: Snapshot, grant: Assignment) -> Document:
        """只接收任务标识及版本信息。发布的几何始终从相同事务快照的正式草稿读取。"""
        op = data["op"]
        if op == "job":
            if grant.job != _field(data, "key"):
                raise PermissionError
            return self.publisher.job(grant.job) or _problem(404, "尚未收到本机发布任务。")
        base = binding(self.config, snap, grant)[0]
        if op == "overlay":
            if (grant.moved or not grant.draft or grant.base != base or data.get("base") != base
                    or type(data.get("version")) is not int or data["version"] != grant.version):
                raise FileExistsError
            generation(self.runtime, snap.plan, grant.channel)
            return {"version": snap.plan.channels[grant.channel].version}
        if op == "frame":
            return self._freeze(data, snap, grant, base)
        with self._lock:
            frozen = self._frames.get(_field(data, "frameRef"))
        if (not frozen or frozen.task != data["task"] or frozen.session != data["session"]
                or frozen.base != base or data.get("base", base) != base or time.monotonic() >= frozen.expires):
            raise FileExistsError
        epoch = generation(self.runtime, snap.plan, grant.channel)
        if frozen.cursor.split(".")[0] != epoch:
            raise FileExistsError
        if op == "check":
            return {"valid": True}
        if (not grant.draft or grant.base != base or data.get("base") != base
                or type(data.get("version")) is not int or data.get("version") != grant.version):
            raise FileExistsError
        draft = json.loads(grant.draft, object_pairs_hook=unique_fields)
        if op == "validate":
            result = self.publisher.preview(grant.channel, draft, snap.digest, grant.moved)
            latest, actor = self._authorize(data)
            if (actor != grant or binding(self.config, latest, actor)[0] != base
                    or generation(self.runtime, latest.plan, grant.channel) != epoch):
                raise FileExistsError
            return result
        if op != "publish" or not grant.can_apply(data):
            raise PermissionError
        key, digest = _field(data, "key"), _field(data, "digest")
        context = {"task": _field(data, "task"), "session": _field(data, "session"), "user": grant.user,
                   "key": key, "digest": digest, "version": grant.version, "base": base,
                   "epoch": epoch, "channel": grant.channel, "device": binding(self.config, snap, grant)[1]}
        return self.publisher.publish(grant.channel, draft, snap.digest, grant.moved, key, context, digest)

    def _read(self, line: bytes) -> tuple[Document, Assignment | None]:
        """限制请求字段并投影稳定错误，阻止服务地址、文件名和堆栈外发。

        :param line: 来自同账号套接字的一行命令。
        :returns: 公开响应和仅控制器持有的有效授权。
        """
        try:
            data = json.loads(line, object_pairs_hook=unique_fields)
            if not isinstance(data, dict) or data.keys() - {
                "op", "task", "session", "key", "frameRef", "version", "base", "digest",
            }:
                raise PermissionError
            snap, grant = self._authorize(data)
            return self._operation(data, snap, grant), grant
        except FileExistsError:
            result = _problem(409, "定格、草稿或计划已更新，请重新定格并核对生效时间。")
        except PermissionError:
            result = _problem(403, "标定授权、机位或维护状态不符，请核对本机任务。")
        except BlockingIOError:
            result = _problem(423, "本机计划正在切换，请稍后重试。")
        except ValueError as exc:
            # 仅透传本机几何业务校验中的中文提示。
            message = str(exc)
            safe = re.fullmatch(r"[\u4e00-\u9fff0-9 ，。、（）]{2,100}", message)
            result = _problem(422, message if safe else "请检查标定几何和计划内容。")
        except (OSError, sqlite3.Error, KeyError, TypeError, RecursionError):
            result = _problem(503, "标定暂不可用，请检查机位连接、监控桥和本机计划。")
        return result, None

    def respond(self, line: bytes) -> bytes:
        """处理一次性命令，不允许向浏览器发送本机授权信息。

        :param line: 单行请求。
        :returns: 公开响应。
        """
        return json.dumps(self._read(line)[0], allow_nan=False).encode()

    async def watch(self, data: Document, reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """同一授权只能监听一个发布编号或一个定格。先挂监听再读当前态，重连不回放中间消息。

        :param data: 已确认订阅操作的请求对象。
        :param reader: 检查订阅者断开或额外输入。
        :param writer: 按行推送公开快照或受限错误。
        """
        job = "key" in data
        if data.keys() != {"op", "task", "session", "key" if job else "frameRef"}:
            return
        query = json.dumps(dict(data, op="job" if job else "check")).encode()
        changed = asyncio.Event()
        disconnected = asyncio.create_task(reader.read(1))
        epoch: asyncio.Task[None] | None = None

        def leave(_: asyncio.Task[bytes]) -> None:
            """对端断开后立即释放目录和机位订阅。

            :param _: 已结束的读端任务。
            """
            changed.set()

        disconnected.add_done_callback(leave)
        try:
            with ExitStack() as stack:
                stack.enter_context(watch_access(self.authority, changed.set))
                if job:
                    journal = self.publisher.journal
                    stack.enter_context(watch_directory(journal.parent, changed.set, suffixes=(journal.name,)))
                else:
                    stack.enter_context(watch_directory(self.config.parent, changed.set))
                previous = None
                ping = time.monotonic() + _HEARTBEAT
                while not disconnected.done():
                    changed.clear()
                    result, grant = await asyncio.to_thread(self._read, query)
                    if epoch and epoch.done():
                        result = _problem(503, "采集状态订阅已断开，请重新定格。")
                    if result != previous:
                        writer.write(json.dumps(result, allow_nan=False).encode() + b"\n")
                        await asyncio.wait_for(writer.drain(), 1)
                        previous = result
                        ping = time.monotonic() + _HEARTBEAT
                    if not grant or "error" in result or (job and result.get("state") not in {
                            "queued", "switching", "waiting"}):
                        return
                    deadline = time.monotonic() + grant.expires / 1000 - time.time()
                    if not job:
                        with self._lock:
                            frame = self._frames.get(_field(data, "frameRef"))
                        if frame is None:
                            continue
                        deadline = min(deadline, frame.expires)
                        if not epoch:
                            epoch = asyncio.create_task(watch_epoch(self.runtime, grant.channel, changed.set))
                    while (now := time.monotonic()) < deadline:
                        if now >= ping:
                            writer.write(b"\n")
                            await asyncio.wait_for(writer.drain(), 1)
                            ping = now + _HEARTBEAT
                        if changed.is_set():
                            break
                        try:
                            await asyncio.wait_for(changed.wait(), min(deadline, ping) - now)
                        except TimeoutError:
                            pass
        finally:
            disconnected.cancel()
            if epoch:
                epoch.cancel()
                await asyncio.gather(epoch, return_exceptions=True)
            await asyncio.gather(disconnected, return_exceptions=True)


async def serve(path: Path, control: Controller) -> None:
    """本账号独占本机套接字。仅限带内核对端凭据的连接，调度不占用请求线程。"""
    done = asyncio.Event()
    loop = asyncio.get_running_loop()
    for sig in (signal.SIGTERM, signal.SIGINT):
        loop.add_signal_handler(sig, done.set)
    clients = streams = 0

    async def handle(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """先检查 UID 和并发，再按长度和时限读取一条请求。"""
        nonlocal clients, streams
        stream = False
        clients += 1
        try:
            peer = writer.get_extra_info("socket")
            _, uid, _ = struct.unpack("iII", peer.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
            if uid != os.getuid() or clients > _LIMIT or done.is_set():
                return
            line = await asyncio.wait_for(reader.readline(), 1)
            if line.endswith(b"\n"):
                data = json.loads(line, object_pairs_hook=unique_fields)
                if isinstance(data, dict) and data.get("op") == "watch":
                    if streams >= _LIMIT:
                        return
                    clients -= 1
                    streams += 1
                    stream = True
                    await control.watch(data, reader, writer)
                else:
                    writer.write(await asyncio.to_thread(control.respond, line))
                    await asyncio.wait_for(writer.drain(), 1)
        except (OSError, ValueError, RecursionError):
            writer.transport.abort()
        finally:
            if stream:
                streams -= 1
            else:
                clients -= 1
            writer.close()

    with bind_local(path, os.getuid()) as listener:
        async with await asyncio.start_unix_server(handle, sock=listener, limit=4096):
            _LOG.info("本机标定控制器已就绪")
            await control.publisher.drive(control.authority.bridge, done)


def main() -> None:
    """启动独立标定服务。所有资源仅从本机命令行装配。"""
    os.umask(0o077)
    logging.basicConfig(level=logging.INFO)
    cv2.setNumThreads(1)
    parser = argparse.ArgumentParser(description=__doc__)
    for flag in ("config", "runtime", "db", "state", "accounts", "shops", "bridge", "socket"):
        parser.add_argument("--" + flag, type=Path, required=True)
    parser.add_argument("--origin", required=True)
    args = parser.parse_args()
    for value in vars(args).values():
        if isinstance(value, Path) and not value.is_absolute():
            parser.error("标定服务只能使用本机绝对路径")
    private_dir(args.state, create=True)
    authority = Authority(args.accounts, args.shops, args.origin, args.bridge)
    controller = Controller(args.config, args.runtime, args.db, args.state, authority)
    asyncio.run(serve(args.socket, controller))


if __name__ == "__main__":
    main()
