"""新增机位的局域网只读分发。仅拉取管理器的静音回环流，独立于原有固定机位出口。"""

import json
import logging
import os
import re
import subprocess
import threading
import time
from ipaddress import IPv4Address, IPv4Network
from pathlib import Path

from ..capture.network import private_ip
from ..live import lan
from ..onvif.model import Device
from ..onvif.publisher import Publisher

_LOG = logging.getLogger(__name__)
# 管理器分配的私有回环路径，不接受用户提供的外部地址、模板或 URL 参数。
_LOCAL = re.compile(r"rtsp://127\.0\.0\.1:18563/[0-9a-f]{32}")


def _configuration(devices: list[Device], paths: dict[str, str]) -> dict:
    """按机位构造独立的 /32 读取权限，只能在首位读者到来后拉取回环流。"""
    first = devices[0]
    return {
        "rtspAddress": f"{first.host}:{first.rtsp_port}",
        "rtspTransports": ["tcp"],
        "api": False, "metrics": False, "pprof": False, "playback": False,
        "rtmp": False, "hls": False, "webrtc": False, "srt": False, "moq": False,
        "authMethod": "internal",
        "authInternalUsers": [
            {
                "user": "any", "ips": [str(d.allowed[0])],
                "permissions": [
                    {"action": "read", "path": f"{d.camera}/{codec}"} for codec in d.codecs
                ],
            }
            for d in devices
        ],
        "pathDefaults": {
            "sourceOnDemand": True, "sourceOnDemandStartTimeout": "15s",
            "sourceOnDemandCloseAfter": "10s", "rtspTransport": "tcp", "maxReaders": 6,
        },
        "paths": {name: {"source": path} for name, path in paths.items()},
    }


class Relay:
    """仅启动本管理器专属的 MediaMTX 子进程，校验后通过文件事件增量应用。"""

    def __init__(self, directory: Path) -> None:
        """配置与日志中转只保存在专用目录和进程内存中。"""
        self.file = directory / "sharing" / "mediamtx.yml"
        self.process: subprocess.Popen[bytes] | None = None
        self.watcher: threading.Thread | None = None
        self._content = ""
        self._next_reload = 0.0
        self.ready = threading.Event()
        self.reloaded = threading.Event()

    def _watch(self, child: subprocess.Popen[bytes]) -> None:
        """只识别项目内置版本的启动和热载信号，丢弃可能含私有地址的子进程输出。"""
        if child.stdout is not None:
            for line in child.stdout:
                if b" INF [RTSP] started with listeners on " in line:
                    self.ready.set()
                elif b" INF reloading configuration (file changed)" in line:
                    self.reloaded.set()

    def apply(self, configuration: dict) -> None:
        """无变化时复用进程，更新失败时不将未确认配置视作已生效。"""
        content = json.dumps(configuration, sort_keys=True, separators=(",", ":"))
        running = self.process is not None and self.process.poll() is None
        if running and self._content == content:
            return
        if not running:
            self.close()
        self.file.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        if self.file.parent.is_symlink() or self.file.parent.stat().st_mode & 0o077:
            raise PermissionError("局域网出口目录必须私有")
        # v1.23 的配置监听会合并一秒内的文件事件。连续更换授权时先等撤销完成，
        # 防止后一份配置的重载事件被忽略且不得为一次更改重启其它通道。
        if running and (delay := self._next_reload - time.monotonic()) > 0:
            time.sleep(delay)
        self.reloaded.clear()
        lan.save(self.file, content, Path("mediamtx"))
        if not running:
            self.ready.clear()
            self.process = subprocess.Popen(
                ["mediamtx", str(self.file)], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                env={"PATH": os.pathsep.join(os.get_exec_path()), "GOMAXPROCS": "2"},
            )
            self.watcher = threading.Thread(
                target=self._watch, args=(self.process,), name="sharing-rtsp", daemon=True
            )
            self.watcher.start()
        signal = self.reloaded if running else self.ready
        if not signal.wait(timeout=2) or self.process is None or self.process.poll() is not None:
            self.close()
            raise OSError("局域网视频出口启动或更新失败")
        if running:
            self._next_reload = time.monotonic() + 1.1
        self._content = content
        _LOG.info("动态局域网视频出口已更新，路径数 %s", len(configuration["paths"]))

    def close(self) -> None:
        """收回本进程创建的出口并清除磁盘中的临时回环路径。"""
        child = self.process
        if child is not None:
            if child.poll() is None:
                child.terminate()
                try:
                    child.wait(timeout=2)
                except subprocess.TimeoutExpired:
                    child.kill()
                    child.wait()
            if self.watcher is not None:
                self.watcher.join(timeout=1)
            if child.stdout is not None:
                child.stdout.close()
            self.process = None
            self.watcher = None
        if self.file.parent.is_dir() and not self.file.parent.is_symlink():
            self.file.unlink(missing_ok=True)
        self._content = ""


class Sharing:
    """由设备管理器串行驱动，保存最后一次成功发布的机位及其受限媒体路径。"""

    def __init__(
        self, bind: str, directory: Path, rtsp_port: int = 18564, base_port: int = 18100
    ) -> None:
        """只记录管理器指定的私网地址与端口，不默认监听局域网。"""
        if (
            not private_ip(IPv4Address(bind))
            or not 1024 <= base_port <= 65535 - 63
            or not 1024 <= rtsp_port <= 65535
            or base_port <= rtsp_port < base_port + 64
            or {rtsp_port, *range(base_port, base_port + 64)} & {8554, 18081, 18082}
        ):
            raise ValueError("局域网出口地址或端口无效")
        self.bind = bind
        self.rtsp_port = rtsp_port
        self.base_port = base_port
        self._relay = Relay(directory)
        self._publisher = Publisher()
        self._active: list[Device] = []
        self._paths: dict[str, str] = {}

    def _prepare(self, channels: list[dict]) -> tuple[list[Device], dict[str, str]]:
        """在改动任何监听前复核设备标识、直连授权、来源和全部媒体元数据。"""
        _, networks = lan.network(self.bind, None, self.rtsp_port)
        subnet = IPv4Network(networks[0])
        devices: list[Device] = []
        paths: dict[str, str] = {}
        for channel in channels:
            name, slot, reader = channel["id"], channel["slot"], IPv4Address(channel["reader"])
            if (
                not re.fullmatch("cam[0-9a-f]{16}", name)
                or type(slot) is not int or not 0 <= slot < 64
                or reader not in subnet or str(reader) == self.bind
                or reader in (subnet.broadcast_address, subnet.network_address)
                or any(d.camera == name or d.port == self.base_port + slot or d.uuid == channel["uuid"] for d in devices)
            ):
                raise ValueError("共享机位身份或授权读者无效")
            codecs = ("h264", "h265") if channel.get("h265") else ("h264",)
            d = Device(
                camera=name, name=channel["name"], host=self.bind, port=self.base_port + slot,
                uuid=channel["uuid"], allowed=(IPv4Network(f"{reader}/32"),),
                width=channel["width"], height=channel["height"], fps=channel["fps"],
                rtsp_port=self.rtsp_port, codecs=codecs, fixed_encoder=False,
            )
            for codec in codecs:
                source = channel[codec]
                if not isinstance(source, str) or not _LOCAL.fullmatch(source) or source in paths.values():
                    raise ValueError("共享来源必须为独立的本机静音视频")
                paths[f"{name}/{codec}"] = source
            devices.append(d)
        return sorted(devices, key=lambda device: device.port), paths

    def _withdraw_changed(self, active: list[Device], paths: dict[str, str], target: list[Device]) -> None:
        """换读者前先移除对应路径，防止现有 RTSP 会话绕过后续新授权。"""
        grants = {device.camera: device.allowed for device in target}
        if not any(d.camera in grants and d.allowed != grants[d.camera] for d in active):
            return
        retained = [d for d in active if d.allowed == grants.get(d.camera)]
        if not retained:
            self._relay.close()
            return
        previous = {
            f"{d.camera}/{codec}": paths[f"{d.camera}/{codec}"]
            for d in retained for codec in d.codecs
        }
        self._relay.apply(_configuration(retained, previous))

    def apply(self, channels: list[dict]) -> None:
        """在动态设备发布失败时收回临时权限，允许管理器再应用上一个快照。"""
        if not channels:
            self.close()
            return
        devices, paths = self._prepare(channels)
        self._withdraw_changed(self._active, self._paths, devices)
        self._relay.apply(_configuration(devices, paths))
        try:
            self._publisher.apply(devices)
        except Exception:
            if self._active:
                try:
                    self._withdraw_changed(devices, paths, self._active)
                    self._relay.apply(_configuration(self._active, self._paths))
                except Exception:
                    self.close()
            else:
                self.close()
            raise
        self._active, self._paths = devices, paths

    def check(self) -> None:
        """供管理器定期检查，重建已退出的动态服务，不重新连接摄像头。"""
        if self._active:
            self._relay.apply(_configuration(self._active, self._paths))
            self._publisher.apply(self._active)

    def close(self) -> None:
        """撤回全部增量授权，固定机位的旧监听与读者连接不受影响。"""
        self._active, self._paths = [], {}
        self._relay.close()
        self._publisher.close()
