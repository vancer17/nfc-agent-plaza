"""单镜定格与复核。只转交监控桥已遮挡的 JPEG，定格依据不复用实时轮询游标。"""

import json
import os
import re
import socket
import struct
import time
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path

from camera_edge import preview_inputs, request_sample

from .calibration_access import Assignment
from .calibration_plan import Snapshot
from .config import Plan
from .frames import subscribed
from .maintenance import review
from .sharing_store import unique_fields


def masked_frame(path: Path, plan: Plan, key: str, moved: bool) -> tuple[str, bytes]:
    """向指定的普通桥或维护桥索取一次已遮挡帧，验证原画幅和代次游标。

    :param path: 启动配置中的私有套接字。
    :param plan: 当前已核准计划。
    :param key: 任务通道。
    :param moved: 维护中只能使用取景桥。
    :returns: 真实显示帧的代次游标和遮挡后的图片。
    """
    channel = plan.channels[key]
    query = {"shop": plan.shop, "gateway": plan.gateway, "op": "install-frame" if moved else "frame",
             "channel": key, "version": channel.version, "after": ""}
    begin = time.monotonic()
    with socket.socket(socket.AF_UNIX) as client:
        client.settimeout(1.2)
        client.connect(str(path))
        _, uid, _ = struct.unpack("iII", client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, 12))
        if uid != os.getuid():
            raise PermissionError
        client.sendall(json.dumps(query).encode() + b"\n")
        with client.makefile("rb") as reader:
            header = json.loads(reader.readline(2048), object_pairs_hook=unique_fields)
            if not isinstance(header, dict) or header.get("ok") is not True:
                raise OSError("无法取得遮挡画面")
            size, cursor = header["length"], header["cursor"]
            if (type(size) is not int or not 4 <= size <= 480_000 or not isinstance(cursor, str)
                    or not re.fullmatch(r"[A-Za-z0-9]{1,64}\.[1-9]\d{0,18}", cursor)
                    or (header["width"], header["height"]) != channel.size):
                raise OSError("画面信息失效")
            jpeg = reader.read(size)
            if (len(jpeg) != size or not jpeg.startswith(b"\xff\xd8") or not jpeg.endswith(b"\xff\xd9")
                    or not 0 <= header["ageMs"] < 1000 - (time.monotonic() - begin) * 1000):
                raise OSError("定格超时")
            return cursor, jpeg


def generation(runtime: Path, plan: Plan, key: str) -> str:
    """复核 P0 当前机位、代次与在线状态。原始像素绝不用于生成浏览器响应。"""
    header, payload = request_sample(runtime, key)
    if header.get("ok") is not True:
        raise OSError("采集不可用")
    now = time.monotonic_ns()
    sample = subscribed(plan.channels[key], header, payload, now)
    if now - sample.received > 1_000_000_000 or abs(time.time() - sample.utc) > 1.1 or not plan.active(sample.utc):
        raise OSError("帧已过期")
    return sample.epoch


def binding(config: Path, snap: Snapshot, grant: Assignment) -> tuple[str, str]:
    """将整计划和实际机位绑定到草稿。同名同画幅换源后拒绝旧表单。"""
    key = grant.channel
    if not snap.plan.active(time.time()):
        raise PermissionError
    _, pending = review(config, snap.plan, key if grant.moved else None)
    if grant.moved != (pending == key):
        raise PermissionError
    device = preview_inputs(config.parent).get(key)
    if not device or device[0] != snap.plan.channels[key].source:
        raise PermissionError
    fields = [snap.digest, snap.stamp, grant.binding, key, grant.moved, device]
    return sha256(json.dumps(fields).encode()).hexdigest(), device[1]


@dataclass(frozen=True, slots=True)
class Freeze:
    """内存中仅保留定格身份，任务结束或超过短时上限后必须重新取景。"""

    task: str
    session: str
    base: str
    cursor: str
    expires: float
