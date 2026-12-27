"""增量 ONVIF 发布。只向显式授权的读者响应发现和 HTTP 查询，不处理 RTSP 或上游凭据。"""

import logging
import socket
import threading

from . import discovery
from .model import Device
from .service import Application

_LOG = logging.getLogger(__name__)


class _Listener:
    """每个虚拟设备独占一个受限 HTTP 入口，变更同一端口的机位时原子替换分派表。"""

    def __init__(self, device: Device) -> None:
        """先绑定端口再启动工作线程，端口冲突时不留下后台资源。"""
        from waitress import create_server

        self.app = Application([device])
        self.stop = threading.Event()
        self.connections: dict = {}
        sock = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        try:
            sock.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            sock.bind((device.host, device.port))
            self.server = create_server(
                self.app, sockets=[sock], map=self.connections, threads=1,
                connection_limit=10, channel_timeout=10, cleanup_interval=3,
                max_request_header_size=16384, max_request_body_size=65536,
                expose_tracebacks=False, clear_untrusted_proxy_headers=True,
            )
        except Exception:
            sock.close()
            raise
        self.thread = threading.Thread(target=self._serve, name="onvif-http", daemon=True)
        self.thread.start()

    def _serve(self) -> None:
        """只驱动本机位连接；下线时关闭持续连接并回收 Waitress 线程池。"""
        from waitress import wasyncore

        try:
            while self.connections and not self.stop.is_set():
                wasyncore.loop(timeout=0.2, count=1, map=self.connections, use_poll=True)
        finally:
            wasyncore.close_all(map=self.connections, ignore_all=True)
            self.server.task_dispatcher.shutdown(timeout=1)
            if not self.stop.is_set():
                _LOG.error("动态 ONVIF 设备服务中断")

    def revoke(self) -> None:
        """立即撤销身份和白名单，不等待连接清理。"""
        self.app.ports = {}
        self.stop.set()

    def close(self) -> None:
        """等候本机位 HTTP 服务结束。"""
        self.revoke()
        self.thread.join(timeout=2)


class Publisher:
    """动态机位复用同一发现套接字，现有固定机位的发现服务仍独立运行。"""

    def __init__(self) -> None:
        """尚未授权的门店不创建监听或后台线程。"""
        self._devices: list[Device] = []
        self._listeners: dict[int, _Listener] = {}
        self._thread: threading.Thread | None = None
        self._stop = threading.Event()

    def _discover(self, ready: threading.Event) -> None:
        """只回应该门店接口上的授权读者，不发含机位信息的组播公告。"""
        try:
            discovery.run(self._devices, self._stop, ready=ready)
        except OSError as error:
            _LOG.error("动态 ONVIF 发现异常，系统错误码 %s", error.errno)

    def apply(self, devices: list[Device]) -> None:
        """增量配置所选端口，只有全部新增端点可用后才更新动态发现清单。"""
        if not devices:
            self.close()
            return
        Application(devices)
        if self._devices and devices[0].host != self._devices[0].host:
            raise ValueError("动态 ONVIF 不能改变监听网卡")
        staged: dict[int, _Listener] = {}
        try:
            for device in devices:
                current = self._listeners.get(device.port)
                if current is None or not current.thread.is_alive():
                    staged[device.port] = _Listener(device)
        except Exception:
            for listener in staged.values():
                listener.close()
            raise
        self._listeners.update(staged)
        for d in devices:
            self._listeners[d.port].app.ports = {str(d.port): d}
        self._devices[:] = devices
        retired = [self._listeners.pop(port) for port in self._listeners.keys() - {d.port for d in devices}]
        for listener in retired:
            listener.revoke()
        for listener in retired:
            listener.close()
        if self._thread is None or not self._thread.is_alive():
            ready = threading.Event()
            self._stop.clear()
            self._thread = threading.Thread(
                target=self._discover, args=(ready,), name="onvif-discovery", daemon=True
            )
            self._thread.start()
            if not ready.wait(1.5) or not self._thread.is_alive():
                self.close()
                raise OSError("动态 ONVIF 发现启动失败")

    def close(self) -> None:
        """关闭本管理器创建的服务，保留旧的虚拟设备及其发现端口。"""
        self._stop.set()
        for listener in self._listeners.values():
            listener.revoke()
        if self._thread is not None:
            self._thread.join(timeout=1.5)
            self._thread = None
        self._devices.clear()
        for listener in self._listeners.values():
            listener.close()
        self._listeners.clear()
