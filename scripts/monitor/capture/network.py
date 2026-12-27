"""门店直连校验。仅检查已登记的米家设备，绝不扫描网段或修改防火墙。"""

import json
import re
import subprocess
from ipaddress import IPv4Address, IPv4Interface, IPv4Network

# CS2 规则只覆盖私网 IPv4，不能使用环回、链路本地或其他保留地址。
_LAN = tuple(
    IPv4Network(cidr) for cidr in ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
)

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


def _ip(command: str) -> list[dict[str, object]]:
    """以标准输入提供单条只读查询，避免在进程参数中暴露设备地址。"""
    result = subprocess.run(
        ["ip", "-j", "-details", "-4", "-batch", "-"],
        input=command.encode("ascii") + b"\n",
        capture_output=True,
        check=False,
        timeout=2,
        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin", "LC_ALL": "C"},
    )
    if result.returncode:
        if any(
            error in result.stderr
            for error in (
                b"Network is unreachable",
                b"No route to host",
                b"Network is down",
            )
        ):
            raise ConnectionError("无到设备的内核路由")
        raise OSError("无法读取内核网络状态")
    rows = json.loads(result.stdout)
    if not isinstance(rows, list) or any(not isinstance(row, dict) for row in rows):
        raise ValueError("内核返回的网络记录无效")
    return rows


def private_ip(ip: IPv4Address) -> bool:
    """只允许门店内网中的单个 IPv4 设备。"""
    return any(ip in network for network in _LAN)


def verify_network(address: str, mac: str) -> None:
    """核验与指定 IP 的直连路由。仅对清单内的设备发一次回显，令内核重新确认邻居。"""
    ip = IPv4Address(address)
    if not private_ip(ip):
        raise ValueError("invalid_endpoint")
    (route,) = _ip(f"route get {ip} ipproto udp dport 32108")
    device = route["dev"]
    source = route["prefsrc"]
    if (
        not isinstance(device, str)
        or not _DEVICE.fullmatch(device)
        or not isinstance(source, str)
    ):
        raise ValueError("invalid_route")
    (link,) = _ip(f"address show dev {device}")
    if link["ifname"] != device or link.get("linkinfo", {}).get("info_kind") in (
        "tun",
        "wireguard",
        "gre",
        "ipip",
        "sit",
    ):
        raise ValueError("tunnel_route")
    (network,) = [
        IPv4Interface((source, row["prefixlen"])).network
        for row in link["addr_info"]
        if row.get("local") == source
    ]
    if (
        route.get("type", "unicast") != "unicast"
        or "gateway" in route
        or "via" in route
        or ip not in network
        or source == address
        or network.prefixlen < 31
        and ip in (network.network_address, network.broadcast_address)
    ):
        raise ValueError("routed_network")
    reply = subprocess.run(
        ["ping", "-n", "-W", "1", "-c", "1", "-I", device, address],
        timeout=3,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        env={"PATH": "/usr/sbin:/usr/bin:/sbin:/bin"},
        check=False,
    )
    (row,) = _ip(f"neigh show to {ip}/32 dev {device}")
    states = set(row.get("state", []))
    if (
        row.get("dst") != address
        or row.get("dev", device) != device
        or normalize_mac(row.get("lladdr")) != mac
        or not (
            states & {"REACHABLE", "PERMANENT"}
            or reply.returncode == 0
            and states & {"STALE", "DELAY", "PROBE"}
        )
    ):
        raise ValueError("neighbor_unconfirmed")
