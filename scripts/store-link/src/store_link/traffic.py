"""互联进程对本机客流域的最小接口。调用端不接触账号库、分析库或实时视频。"""

import asyncio
import json
import socket
import struct
from typing import Any, TypedDict

from .config import Message, Refused, Settings, now


def peer_uid(stream: asyncio.StreamWriter) -> int:
    """由内核提供本机对端用户，不接受消息中的身份声明。

    :param stream: 已连接的 Unix 套接字。
    """
    sock = stream.get_extra_info("socket")
    return int(
        struct.unpack("3i", sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[
            1
        ]
    )


def validate(value: Any) -> Message:
    """按双端共同的最小投影拒绝原始桶或不一致的统计。

    :param value: 本地只读服务或对端返回的摘要。
    """
    if not isinstance(value, dict) or set(value) != {
        "state",
        "start",
        "end",
        "asOf",
        "revision",
        "plannedMs",
        "validMs",
        "entries",
    }:
        raise Refused("invalid")
    if any(
        type(value[k]) is not int or not 0 <= value[k] < 2**53
        for k in ("start", "end", "asOf", "revision", "plannedMs", "validMs")
    ):
        raise Refused("invalid")
    state, entries, valid = value["state"], value["entries"], value["validMs"]
    if (
        value["end"] != now() // 300000 * 300000
        or value["start"] != value["end"] - 300000
        or value["asOf"] // 300000 * 300000 != value["end"]
        or not valid <= value["plannedMs"] <= 300000
    ):
        raise Refused("stale")
    if state in ("complete", "partial"):
        if (
            type(entries) is not int
            or not 0 <= entries < 2**53
            or not valid
            or (state == "complete") != (valid == 300000)
        ):
            raise Refused("invalid")
    elif (
        state
        not in ("missing", "pending", "waiting", "delayed", "unplanned", "unavailable")
        or entries is not None
    ):
        raise Refused("invalid")
    return value


class Source(TypedDict):
    """仅在本机目录使用的门店及其门线展示名。"""

    shopId: str
    label: str


class Traffic:
    """本机受信来源，允许无摄像头的总部不安装此服务。"""

    def __init__(self, cfg: Settings) -> None:
        """固定互联所属的门店域。

        :param cfg: 经启动入口校验的本机配置。
        """
        self.cfg = cfg

    async def _call(self, op: str, **params: object) -> dict[str, Any]:
        """每次查询使用独立短连接，限制响应长度和实际等待时间。

        :param op: 允许的客流操作。
        :param params: 来源引用与授权时刻。
        """
        if not self.cfg.traffic:
            raise Refused("source_invalid")
        try:
            async with asyncio.timeout(0.85):
                reader, writer = await asyncio.open_unix_connection(self.cfg.traffic)
                try:
                    if peer_uid(writer) != self.cfg.traffic_uid:
                        raise Refused("denied")
                    writer.write(
                        json.dumps(dict(op=op, owner=self.cfg.owner, **params)).encode()
                        + b"\n"
                    )
                    await writer.drain()
                    packet = json.loads(await reader.readline())
                    if not isinstance(packet, dict) or "error" in packet:
                        raise Refused(
                            "source_invalid"
                            if isinstance(packet, dict)
                            and packet.get("error") == "source_invalid"
                            else "unavailable"
                        )
                    return packet
                finally:
                    writer.close()
                    await writer.wait_closed()
        except (OSError, ValueError, TypeError):
            raise Refused("unavailable") from None

    async def sources(self) -> dict[str, Source]:
        """列举获准门线的稳定指纹和本地展示名。"""
        if not self.cfg.traffic:
            return {}
        rows = (await self._call("sources")).get("sources")
        if (
            not isinstance(rows, list)
            or len(rows) > 256
            or not all(
                isinstance(r, dict)
                and r.keys() == {"id", "label", "shopId"}
                and all(
                    isinstance(r.get(k), str)
                    and 0 < len(r[k]) <= 256
                    and r[k].isprintable()
                    for k in ("id", "label", "shopId")
                )
                for r in rows
            )
        ):
            raise Refused("unavailable")
        sources = {r["id"]: Source(shopId=r["shopId"], label=r["label"]) for r in rows}
        if len(sources) != len(rows):
            raise Refused("unavailable")
        return sources

    async def read(self, source: str, since: int) -> Message:
        """只允许来源节点决定统计窗和有效授权起点。

        :param source: 本次核准的绑定指纹。
        :param since: 连续授权开始毫秒。
        """
        result = validate(
            (await self._call("summary", source=source, since=since)).get("summary")
        )
        if since > int(str(result["start"])) and result["state"] != "waiting":
            raise Refused("denied")
        return result
