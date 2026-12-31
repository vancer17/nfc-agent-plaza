"""单站点标准视频接入。私有设备登记是权威数据，既有 Web 和分析服务只读不含授权的投影。"""

import copy
import secrets
import threading
import time
from pathlib import Path

from ..capture.service import read_private
from ..site_config import _write, merge_devices, monitor_lock
from . import client, media
from .admission import DeviceError, Network, authorize, endpoint, validate_profiles
from .broker import Broker, local
from .sharing import Sharing

_LIMIT = 2 * 1024 * 1024


def _channels(devices: list[dict]):
    """按登记顺序遍历机位，不把主、辅流算作两个通道。"""
    return (channel for device in devices for channel in device["channels"])


def _projection(shop: str, devices: list[dict]) -> dict:
    """只向原有服务投影稳定机位和不含上游地址的回环 URL。"""
    return {"shopId": shop, "sources": [
        {"id": c["id"], "cameraId": c["id"], "shopId": shop, "label": c["label"], "enabled": c["enabled"],
         **{kind: local(p["alias"]) for kind, p in c["profiles"].items()}}
        for c in _channels(devices)
    ]}


def _exports(devices: list[dict]) -> list[dict]:
    """新机位不继承旧全局共享策略，显式授权单个读者后才分发主码流。"""
    result = []
    for c in _channels(devices):
        if c["enabled"] and c["reader"]:
            main = c["profiles"]["main"]
            entry = {k: c[k] for k in ("id", "reader", "uuid", "slot")}
            entry.update(name=c["label"], h264=local(main["alias"]), **{k: main[k] for k in ("width", "height", "fps")})
            if main["codec"] == "h265":
                entry["h265"] = local(main["raw"])
            result.append(entry)
    return result


class Manager:
    """统一串行化写入与临时授权。过期、跨会话或版本不符的操作均不能提交。"""

    def __init__(self, shop: str, network: Network, config: Path, private: Path, temporary: Path) -> None:
        """先验证站点与私有登记，再恢复按需路径。首次启动不改动已部署的小米清单。"""
        self.shop, self.network, self.config = shop, network, config
        self.projection = config.with_name("devices.json")
        self.registry = private / "registry.json"
        self.lock = threading.Lock()
        self.tickets: dict[str, tuple] = {}
        self.last_discovery = -100.0
        self.attempts: dict[str, float] = {}
        self.state = {"shopId": shop, "version": 0, "devices": []}
        self.broker = Broker(temporary)
        self.sharing = Sharing(network.bind, temporary)
        if self.registry.exists():
            self.state = read_private(self.registry, _LIMIT)
            if self.state["shopId"] != shop:
                raise ValueError("登记门店不匹配")
            with monitor_lock(config.parent):
                projection, merged = self._prepare(self.state["devices"])
                try:
                    self._apply(self.state["devices"])
                    _write(self.projection, projection)
                    _write(config, merged)
                except Exception:
                    self.close()
                    raise
        elif self.projection.exists() and read_private(self.projection)["sources"]:
            raise ValueError("请恢复设备私有登记文件")

    def _prepare(self, devices: list[dict]) -> tuple[dict, dict]:
        """写入前重新核对直连范围、读者回路、去重和既有清单容量。"""
        active = [d for d in devices if self.network.active(d)]
        hosts = {self.network.validate(d["host"]) for d in active}
        seen = set()
        for d in active:
            for c in d["channels"]:
                if c["reader"] and not (self.network.home and c["reader"] in self.network.own):
                    if d.get("virtual"):
                        raise DeviceError("其他广场共享的机位不能再次共享。")
                    if self.network.validate(c["reader"]) in hosts:
                        raise DeviceError("不能把视频共享回上游设备，请选择独立读者。")
                for quality in c["profiles"]:
                    key = endpoint(c[quality], d["host"])
                    if key in seen:
                        raise DeviceError("此视频源已接入。", 409)
                    seen.add(key)
        # 离网机位保留原有布局、名称和标定，只暂停其取流与共享。
        projection = _projection(self.shop, devices)
        try:
            merged = merge_devices(read_private(self.config), projection, self.shop)
        except ValueError:
            raise DeviceError("请检查机位数量、重复配置或站点绑定。", 409) from None
        return projection, merged

    def _apply(self, devices: list[dict]) -> None:
        """本机路径可用后再开放经授权的出口。"""
        active = [d for d in devices if self.network.active(d)]
        self.broker.apply(active)
        self.sharing.apply([entry for entry in _exports(active) if entry["reader"] not in self.network.own])

    def _commit(self, devices: list[dict]) -> dict:
        """在配置渲染锁下更新。先落权威登记，进程意外退出时可重建投影。"""
        state = {"version": self.state["version"] + 1, "shopId": self.shop, "devices": devices}
        with monitor_lock(self.config.parent):
            if self.registry.exists() and read_private(self.registry, _LIMIT)["version"] != self.state["version"]:
                raise DeviceError("设备清单已变化，请刷新后重试。", 409)
            projection, merged = self._prepare(devices)
            previous, base = self._prepare(self.state["devices"])
            try:
                self._apply(devices)
                _write(self.registry, state, _LIMIT)
                _write(self.projection, projection)
                _write(self.config, merged)
            except Exception:
                try:
                    _write(self.registry, self.state, _LIMIT)
                    _write(self.projection, previous)
                    _write(self.config, base)
                finally:
                    try:
                        self._apply(self.state["devices"])
                    except Exception:
                        # 无法确认恢复结果时优先撤权，禁止继续保留未落盘的临时授权。
                        self.sharing.close()
                        raise
                raise DeviceError("配置未生效，请检查媒体端口和本机可用资源。", 503) from None
            self.state = state
            self.tickets.clear()
        return self.listing()

    def _channel(self, c: dict, active: bool) -> dict:
        """管理页只返回机位摘要，分享地址始终指向边缘主机。"""
        main = c["profiles"]["main"]
        item = {k: c[k] for k in ("id", "key", "label")}
        status = "offline" if not active and c["enabled"] else self.broker.status(c)
        item.update(status=status, hasSub="sub" in c, **{k: main[k] for k in ("width", "height", "codec", "fps")})
        if active and c["reader"] and c["reader"] not in self.network.own and c["enabled"]:
            root = f"rtsp://{self.network.bind}:{self.sharing.rtsp_port}/{c['id']}"
            item["share"] = {
                "reader": c["reader"], "h264": root + "/h264",
                "onvif": f"http://{self.network.bind}:{self.sharing.base_port + c['slot']}/onvif/device_service",
            }
            if main["codec"] == "h265":
                item["share"]["h265"] = root + "/h265"
        return item

    def listing(self) -> dict:
        """显式列举公开字段，避免后续设备配置扩展时意外泄露敏感数据。"""
        return {"version": self.state["version"], "canShare": True, "devices": [
            {**{k: d[k] for k in ("id", "name", "host", "kind")},
             "channels": [self._channel(c, self.network.active(d)) for c in d["channels"]]}
            for d in self.state["devices"]
        ]}

    def _discover(self) -> list[dict]:
        """按本机地址、收流读者、设备身份与服务端口去重，保留同一外部主机的其他机位。"""
        devices = self.state["devices"]
        active = [d for d in devices if self.network.active(d)]
        excluded = self.network.own | {c["reader"] for c in _channels(active)}
        known = {c["uuid"] for c in _channels(devices)} | {d["identity"] for d in devices if d["identity"]}
        endpoints = {(d["host"], d["port"]) for d in active if d["kind"] == "onvif"}
        result = []
        for item in client.discover(self.network.bind, self.network.subnet):
            endpoint_key = (item["host"], item["port"])
            if item["host"] in excluded or endpoint_key in endpoints or item["uuid"] in known:
                continue
            result.append(item)
            endpoints.add(endpoint_key)
            if item["uuid"]:
                known.add(item["uuid"])
        return result

    def _connect(self, request: dict, session: str) -> dict:
        """仅在明确授权后读取 Profile，候选不写入持久化登记。"""
        devices = self.state["devices"]
        previous = next((d for d in devices if d["id"] == request.get("deviceId")), {})
        host = request.get("host", previous.get("host", "rtsp"))
        if time.monotonic() < self.attempts.get(host, 0):
            raise DeviceError("设备刚刚连接失败，请稍后再试。", 429)
        try:
            device = authorize(self.network, devices, request)
        except client.ClientError:
            self.attempts[host] = time.monotonic() + 5
            raise
        token = secrets.token_hex(24)
        if len(self.tickets) >= 8:
            self.tickets.pop(next(iter(self.tickets)))
        self.tickets[token] = (session, time.monotonic() + 300, device, previous)
        added = {c["key"] for c in previous.get("channels", [])}
        return {"ticket": token, "name": device["name"], "channels": [
            {"key": c["key"], "label": c["label"], "hasSub": "sub" in c, "added": c["key"] in added}
            for c in device["channels"]
        ]}

    def _confirm(self, request: dict, session: str) -> dict:
        """一次确认最多新增八路，预览既有机位时复用回环视频，避免额外占用上游。"""
        ticket = self.tickets.get(request["ticket"])
        if not ticket or ticket[0] != session or ticket[1] <= time.monotonic():
            raise DeviceError("连接已过期，请重新连接设备。", 409)
        _, _, device, previous = ticket
        self.network.validate(device["host"])
        moved = bool(previous) and not self.network.active(previous)
        if request["action"] == "preview":
            match = next((c for c in device["channels"] if c["key"] == request["key"]), None)
            if not match:
                raise DeviceError("通道不存在。", 404)
            old = next((c for c in previous.get("channels", []) if c["key"] == match["key"]), None)
            if old and old["enabled"] and not moved:
                url = local(old["profiles"].get("sub", old["profiles"]["main"])["alias"])
            else:
                url = media.with_credentials(match.get("sub", match["main"]), device)
            return {"image": media.sample(url, preview=True)["image"]}
        devices = list(self.state["devices"])
        if len(read_private(self.config)["sources"]) + len(request["keys"]) > 64:
            raise DeviceError("当前门店已达到机位数量上限。")
        slots = set(range(64)) - {c["slot"] for c in _channels(devices)}
        channels = validate_profiles(device, previous, request["keys"], slots, moved=moved)
        fresh = {**device, "channels": channels}
        if previous:
            devices[devices.index(previous)] = fresh
        else:
            devices.append(fresh)
        return self._commit(devices)

    def handle(self, request: dict, session: str) -> dict:
        """命令不排队重放。长时间设备连接期间，其他写请求收到明确的繁忙提示。"""
        if not self.lock.acquire(blocking=False):
            raise DeviceError("正在处理另一次设备操作，请稍后重试。", 429)
        try:
            action = request["action"]
            if action == "list":
                return self.listing()
            self.network.refresh()
            if action == "discover":
                if time.monotonic() - self.last_discovery < 5:
                    raise DeviceError("搜索过于频繁，请稍后重试。", 429)
                self.last_discovery = time.monotonic()
                return {"candidates": self._discover()}
            if action == "connect":
                return self._connect(request, session)
            if action != "preview" and request["version"] != self.state["version"]:
                raise DeviceError("设备清单已变化，请刷新后重试。", 409)
            if action in ("preview", "add"):
                return self._confirm(request, session)
            devices = copy.deepcopy(self.state["devices"])
            for d in devices:
                for c in d["channels"]:
                    if c["id"] != request["id"]:
                        continue
                    if action == "enable" or (action == "share" and request["reader"]):
                        if not self.network.active(d):
                            raise DeviceError("该设备不在当前网络，请重新授权。", 409)
                        self.network.validate(d["host"])
                        if action == "share":
                            self.network.validate(request["reader"])
                    if action == "remove":
                        d["channels"].remove(c)
                        if not d["channels"]:
                            devices.remove(d)
                    elif action in ("enable", "disable"):
                        c["enabled"] = action == "enable"
                        if not c["enabled"]:
                            c["reader"] = ""
                    elif action == "share" and c["enabled"]:
                        c["reader"] = request["reader"]
                    else:
                        raise DeviceError("请先启用该通道并检查操作。")
                    return self._commit(devices)
            raise DeviceError("机位不存在，请刷新清单。", 404)
        finally:
            self.lock.release()

    def check(self) -> None:
        """定时释放临时授权并检查子服务，不轮询摄像头。"""
        if self.lock.acquire(blocking=False):
            try:
                now = time.monotonic()
                self.tickets = {k: v for k, v in self.tickets.items() if v[1] > now}
                self.attempts = {k: v for k, v in self.attempts.items() if v > now}
                self.broker.check()
                self.sharing.check()
            finally:
                self.lock.release()

    def close(self) -> None:
        """先收回 LAN 监听，再停止标准设备取流。"""
        with self.lock:
            self.sharing.close()
            self.broker.close()
