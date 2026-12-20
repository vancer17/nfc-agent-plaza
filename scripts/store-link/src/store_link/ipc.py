"""互联服务工作台入口。工作台经受限 Unix Socket 管理，停用时不创建任何 IP 监听。"""

import asyncio
import json
import logging
import os
import stat

from .config import Message, Refused
from .service import Service
from .traffic import peer_uid

LOG = logging.getLogger(__name__)


async def client(
    service: Service, reader: asyncio.StreamReader, writer: asyncio.StreamWriter
) -> None:
    """每个连接只接收一次严格限长的工作台命令，错误响应不带敏感上下文。

    :param service: 本机互联服务实例。
    :param reader: 来自本机 Web 的输入流。
    :param writer: 已建立的 Unix 连接。
    """
    reply: Message
    try:
        if peer_uid(writer) != service.cfg.web_uid:
            raise Refused("forbidden")
        raw = await asyncio.wait_for(reader.readline(), 2)
        cmd = json.loads(raw)
        if not isinstance(cmd, dict):
            raise Refused("invalid")
        reply = await service.call(cmd)
    except Refused as exc:
        reply = {"error": str(exc)}
    except (ValueError, TypeError, KeyError, RecursionError):
        reply = {"error": "invalid"}
    except TimeoutError:
        reply = {"error": "timeout"}
    except Exception as exc:  # noqa: BLE001  本机请求边界不得将第三方异常原文回传或写入日志。
        LOG.error("本地互联请求异常 %s", type(exc).__name__)
        reply = {"error": "unavailable"}
    try:
        writer.write(json.dumps(reply, separators=(",", ":")).encode() + b"\n")
        await asyncio.wait_for(writer.drain(), 1)
    except OSError:
        pass
    finally:
        writer.close()


async def serve(service: Service, stop: asyncio.Event) -> None:
    """每个状态目录独占一份本地服务，退出有序释放所有网络任务。

    :param service: 本机启停和授权管理器。
    :param stop: 进程终止信号。
    """
    cfg = service.cfg
    tasks: set[asyncio.Task[None]] = set()

    def accept(reader: asyncio.StreamReader, writer: asyncio.StreamWriter) -> None:
        """限制同机并发，防止客户端遗留请求。

        :param reader: 请求流。
        :param writer: 响应流。
        """
        if len(tasks) >= 48:
            writer.close()
            return
        task = asyncio.create_task(client(service, reader, writer))
        tasks.add(task)
        task.add_done_callback(tasks.discard)

    parent = cfg.socket.parent.lstat()
    shared = cfg.web_uid != os.getuid()
    if (
        not stat.S_ISDIR(parent.st_mode)
        or parent.st_uid != os.getuid()
        or parent.st_mode & 0o022
        or (
            shared
            and (
                parent.st_mode & 0o777 != 0o710
                or parent.st_gid not in {*os.getgroups(), os.getgid()}
            )
        )
    ):
        raise PermissionError("本机接口需独占目录，跨账号部署使用 0710 受控组")
    server = await asyncio.start_unix_server(
        accept, cfg.socket, limit=8192, start_serving=False
    )
    try:
        if shared:
            os.chown(cfg.socket, -1, parent.st_gid)
        cfg.socket.chmod(0o660 if shared else 0o600)
        await server.start_serving()
        LOG.info("本机互联管理接口就绪")
        async with server:
            while not stop.is_set():
                await service.tick()
                try:
                    await asyncio.wait_for(stop.wait(), 0.5)
                except TimeoutError:
                    pass
    finally:
        server.close()
        for task in tasks:
            task.cancel()
        if tasks:
            await asyncio.gather(*tasks, return_exceptions=True)
        await service.close()
        await server.wait_closed()
        service.ledger.engine.dispose()
        LOG.info("本机互联服务已退出")
