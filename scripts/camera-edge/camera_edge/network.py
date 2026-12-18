"""门店采集网络诊断。仅核对单台已登记米家设备的内核路径和管理员快照，不发包或修改系统。"""

import json
import os
import re
import stat
import subprocess
from dataclasses import dataclass, field
from ipaddress import IPv4Address, IPv4Interface, IPv4Network
from pathlib import Path

# CS2 规则只覆盖私网 IPv4，不能使用环回、链路本地或其他保留地址。
_LAN = tuple(IPv4Network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16"))
# 配置只取文件元数据，规则摘要由管理员单元在本次启动时按设备分别发布。
_CONFIG = Path("/etc/nfc-camera-cs2.conf")
_EVIDENCE = Path("/run/nfc-camera-cs2-evidence")
_PORTS = Path("/proc/sys/net/ipv4/ip_local_port_range")
# 内核接口名可能来自网管工具，传给 ip 批处理前仅接受字母数字等普通名称。
_DEVICE = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,14}")


def normalize_mac(value: object) -> str:
    """将单播网卡地址转成小写冒号格式，拒绝空地址、广播、组播和不一致的分隔符。"""
    if not isinstance(value, str) or not re.fullmatch(
        r"[0-9A-Fa-f]{2}([:-]?)[0-9A-Fa-f]{2}(?:\1[0-9A-Fa-f]{2}){4}", value
    ):
        raise ValueError("网卡地址格式错误")
    raw = bytes.fromhex(value.replace(":", "").replace("-", ""))
    if raw[0] & 1 or not any(raw):
        raise ValueError("需要有效的单播网卡地址")
    return raw.hex(":")


@dataclass(frozen=True, slots=True)
class PathCheck:
    """通道选路结论。常规接口仅显示原因和证据状态，私有明细不参与日志与对象展示。"""

    code: str
    neighbor: str = "unknown"
    firewall: str = "not_checked"
    _details: dict[str, object] = field(default_factory=dict, repr=False)

    def public(self) -> dict[str, object]:
        """只返回固定分类，禁止外泄 IP、网卡名称及配置内容。"""
        return {"code": self.code, "neighbor": self.neighbor, "firewall": self.firewall}

    def details(self) -> dict[str, object]:
        """仅本机管理员主动查看候选和该设备的规则差异时调用。"""
        return {**self.public(), **self._details}


def _ip(command: str) -> list[dict[str, object]]:
    """以标准输入提供单条只读查询，避免在进程参数中暴露设备地址。"""
    result = subprocess.run(
        ["ip", "-j", "-details", "-4", "-batch", "-"], input=command.encode("ascii") + b"\n",
        capture_output=True, check=False, timeout=2, env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"},
    )
    if result.returncode:
        if any(error in result.stderr for error in (b"Network is unreachable", b"No route to host", b"Network is down")):
            raise ConnectionError("无到设备的内核路由")
        raise OSError("无法读取内核网络状态")
    rows = json.loads(result.stdout)
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError("内核返回的网络记录无效")
    return rows


def _neighbor(address: str, device: str, mac: str) -> str:
    """只读同链路当前目标的邻居缓存，旧记录不能确认身份，矛盾记录仍须拦截。"""
    rows = _ip(f"neigh show to {address}/32 dev {device}")
    found = False
    for row in rows:
        if row.get("dst") != address or row.get("dev", device) != device:
            raise ValueError("邻居条目与请求不符")
        if not row.get("lladdr"):
            continue
        if normalize_mac(row["lladdr"]) != mac:
            return "conflict"
        states = row.get("state", [])
        if isinstance(states, list) and ("REACHABLE" in states or "PERMANENT" in states):
            found = True
    return "match" if found else "unknown"


def _snapshot(mac: str) -> tuple[str, int]:
    """只打开目标 MAC 对应的 root 文件，核验目录和文件都只对服务 UID 授予最小权限。"""
    directory = os.open(_EVIDENCE, os.O_PATH | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        parent = os.fstat(directory)
        if parent.st_uid != 0 or stat.S_IMODE(parent.st_mode) != 0o710:
            raise PermissionError("无可信规则目录")
        try:
            fd = os.open(mac, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
        except FileNotFoundError:
            raise LookupError("未登记该设备") from None
        with os.fdopen(fd, "rb") as file:
            info = os.fstat(fd)
            if (info.st_uid != 0 or not stat.S_ISREG(info.st_mode) or stat.S_IMODE(info.st_mode) != 0o640
                    or info.st_nlink != 1 or info.st_size > 256):
                raise PermissionError("无可信规则摘要")
            acl = subprocess.run(
                ["getfacl", "-cpn", f"/proc/self/fd/{directory}", f"/proc/self/fd/{fd}"],
                pass_fds=(directory, fd), stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                timeout=2, check=True, env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
            ).stdout.decode("ascii").split()
            uid = os.getuid()
            if acl != [
                "user::rwx", f"user:{uid}:--x", "group::---", "mask::--x", "other::---",
                "user::rw-", f"user:{uid}:r--", "group::---", "mask::r--", "other::---",
            ]:
                raise PermissionError("规则摘要权限不符")
            return file.read(257).decode("ascii"), info.st_mtime_ns
    finally:
        os.close(directory)


def _firewall(address: str, mac: str, device: str, source: str, details: dict[str, object]) -> str:
    """核对最近应用的规则和当前路径，不读取原始配置内容，不将规则匹配等同于成功收包。"""
    try:
        text, timestamp = _snapshot(mac)
        ports, interface, peer = text.splitlines()
        dev, ip, uid = interface.split()
        allowed, physical = peer.split()
        if (uid != str(os.getuid()) or normalize_mac(physical) != mac
                or not _DEVICE.fullmatch(dev) or not _private(ip) or not _private(allowed)):
            return "unavailable"
        meta = _CONFIG.lstat()
        if (meta.st_uid != 0 or not stat.S_ISREG(meta.st_mode) or stat.S_IMODE(meta.st_mode) != 0o600
                or meta.st_nlink != 1):
            return "unavailable"
        details["applied"] = {"interface": dev, "local_ip": ip, "device_ip": allowed}
        if max(meta.st_mtime_ns, meta.st_ctime_ns) > timestamp:
            details["difference"] = "config_changed"
            return "stale"
        if ports.split() != _PORTS.read_text().split():
            details["difference"] = "port_range_changed"
            return "stale"
        if (dev, ip, allowed) != (device, source, address):
            details["difference"] = "endpoint_changed"
            return "mismatch"
        return "match"
    except LookupError:
        details["difference"] = "device_not_registered"
        return "mismatch"
    except (OSError, ValueError, subprocess.SubprocessError):
        return "unavailable"


def _private(address: str) -> bool:
    """仅接收单个私网单播地址，拒绝主机名、网段及其它特殊地址。"""
    ip = IPv4Address(address)
    return any(ip in network for network in _LAN)


def inspect_path(address: str, mac: str, *, require_firewall: bool) -> PathCheck:
    """核对单台米家相机的 CS2 选路、邻居和可选规则，ready 仅表示可以继续认证。"""
    try:
        mac = normalize_mac(mac)
        if not isinstance(address, str) or not _private(address):
            return PathCheck("invalid_endpoint")
    except ValueError:
        return PathCheck("invalid_endpoint")
    details: dict[str, object] = {"device_ip": address, "device_mac": mac}
    try:
        routes = _ip(f"route get {address} ipproto udp dport 32108")
        if not routes:
            return PathCheck("no_route", _details=details)
        route, = routes
        device, source = route["dev"], route["prefsrc"]
        if not isinstance(device, str) or not _DEVICE.fullmatch(device) or not isinstance(source, str):
            raise ValueError("缺少出口信息")
        details.update(interface=device, local_ip=source)
        link, = _ip(f"address show dev {device}")
        if link["ifname"] != device:
            raise ValueError("出口与地址不符")
        info = link.get("linkinfo", {})
        if isinstance(info, dict) and info.get("info_kind") in ("tun", "wireguard", "gre", "ipip", "sit"):
            return PathCheck("tunnel_route", _details=details)
        addresses = link["addr_info"]
        if not isinstance(addresses, list):
            raise TypeError("无出口地址")
        networks = [IPv4Interface((source, row["prefixlen"])).network
                    for row in addresses if isinstance(row, dict) and row.get("local") == source]
        if not networks:
            raise ValueError("无法核对本机地址")
        network, = networks
        ip = IPv4Address(address)
        if route.get("type", "unicast") != "unicast" or source == address or (
                network.prefixlen < 31 and ip in (network.network_address, network.broadcast_address)):
            return PathCheck("invalid_endpoint")
        if "gateway" in route or "via" in route or ip not in network:
            return PathCheck("routed_network", _details=details)
        neighbor = _neighbor(address, device, mac)
    except ConnectionError:
        return PathCheck("no_route", _details=details)
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError):
        return PathCheck("network_check_failed", _details=details)
    if neighbor == "conflict":
        return PathCheck("neighbor_conflict", neighbor, _details=details)
    policy = _firewall(address, mac, device, source, details) if require_firewall else "not_checked"
    code = "ready" if policy in ("match", "not_checked") else f"firewall_{policy}"
    return PathCheck(code, neighbor, policy, details)
