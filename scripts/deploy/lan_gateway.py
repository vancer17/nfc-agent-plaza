"""识别门店直连网段，单独更新 Caddy。只有入口就绪后才向 Web 发布分享地址。"""

from __future__ import annotations

import argparse
import fcntl
import hashlib
import json
import os
import subprocess
from ipaddress import IPv4Address, IPv4Interface, IPv4Network
from pathlib import Path
from tempfile import NamedTemporaryFile

ROOT = Path(__file__).resolve().parents[2]
PRIVATE = tuple(map(IPv4Network, ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")))


def select_lan(routes: list[dict], links: list[dict], interface: str = "") -> IPv4Interface:
    """只接受直连且地址唯一的门店网络。无默认路由的离线门店可单独指定网卡。"""
    gateways = [r for r in routes if r.get("dst") == "default" and "linkdown" not in r.get("flags", [])]
    if not interface:
        metric = min((r.get("metric", 0) for r in gateways), default=None)
        gateways = [r for r in gateways if r.get("metric", 0) == metric]
        if len(gateways) != 1 or not gateways[0].get("gateway"):
            raise ValueError("无法确定唯一的默认出口，请配置 PLAZA_LAN_INTERFACE")
    device = interface or gateways[0]["dev"]
    choices = set()
    for link in links:
        flags = set(link.get("flags", []))
        if link["ifname"] != device or not {"UP", "LOWER_UP", "BROADCAST"}.issubset(flags):
            continue
        if not interface and device.startswith(("docker", "br-", "veth", "tun", "tap", "tailscale", "wg")):
            continue
        for addr in link["addr_info"]:
            if addr["family"] != "inet" or addr.get("scope") != "global":
                continue
            lan = IPv4Interface((addr["local"], addr["prefixlen"]))
            if not any(lan.network.subnet_of(net) for net in PRIVATE):
                continue
            if lan.ip in (lan.network.network_address, lan.network.broadcast_address):
                continue
            if interface or IPv4Address(gateways[0]["gateway"]) in lan.network:
                choices.add(lan)
    if len(choices) != 1:
        raise ValueError(f"{device} 没有唯一可用的直连私网 IPv4")
    return choices.pop()


def edge_environment(lan: IPv4Interface, admins: str) -> dict[str, str]:
    """工作台默认限本机。额外的管理来源必须逐项指定为本网段的主机地址。"""
    trusted = {lan.ip}
    for value in admins.split():
        address = IPv4Address(value)
        if address not in lan.network or address in (lan.network.network_address, lan.network.broadcast_address):
            raise ValueError("管理设备地址不在门店网段内，请检查 PLAZA_LAN_ADMINS")
        trusted.add(address)
    return {"PLAZA_LAN_IP": str(lan.ip), "PLAZA_LAN_CIDR": str(lan.network),
            "PLAZA_LAN_ADMINS": " ".join(map(str, sorted(trusted)))}


def detect() -> dict[str, str]:
    """只查询本机路由与网卡，不向互联网发起探测。"""
    def network_info(*args: str) -> list[dict]:
        """使用 iproute2 的结构化输出。"""
        return json.loads(subprocess.check_output(["ip", "-j", "-4", *args], timeout=5))

    lan = select_lan(network_info("route", "show", "default"), network_info("address", "show"),
                     os.getenv("PLAZA_LAN_INTERFACE", "").strip())
    return edge_environment(lan, os.getenv("PLAZA_LAN_ADMINS", ""))


def compose(settings: dict[str, str], *args: str) -> None:
    """固定项目和清单。模板内容更改时让 Compose 替换网关，不操作业务容器。"""
    template = ROOT / "deploy/config/Caddyfile.edge"
    env = {**os.environ, **settings, "PLAZA_LAN_CONFIG_SHA": hashlib.sha256(template.read_bytes()).hexdigest()}
    subprocess.run(["docker", "compose", "--env-file", "/dev/null", "-p", "plaza-lan",
                    "-f", str(ROOT / "deploy/compose.edge.yaml"), *args, "caddy"],
                   env=env, check=True, timeout=70, stdout=subprocess.DEVNULL)


def refresh(public: Path) -> None:
    """失去网卡或网关异常时撤下地址。目录挂载保持不变，Web 只会看到完整的新文件。"""
    public.mkdir(mode=0o700, parents=True, exist_ok=True)
    origin = public / "origin"
    try:
        settings = detect()
    except (ValueError, OSError, subprocess.SubprocessError):
        origin.unlink(missing_ok=True)
        # 停止已有实例时 Compose 仍要求插值，此处仅提供占位值，不会启动容器。
        compose(edge_environment(IPv4Interface("10.0.0.1/24"), ""), "stop", "--timeout", "5")
        raise
    url = "http://" + settings["PLAZA_LAN_IP"] + "\n"
    changed = not origin.is_file() or origin.read_text() != url
    if changed:
        origin.unlink(missing_ok=True)
    try:
        compose(settings, "up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "40")
    except (OSError, subprocess.SubprocessError):
        origin.unlink(missing_ok=True)
        raise
    if changed:
        with NamedTemporaryFile("w", dir=public, delete=False) as file:
            file.write(url)
        os.replace(file.name, origin)
        print("顾客入口已更新为", url.strip(), "，请核对门店二维码和 NFC 卡。")


def main() -> None:
    """定时调用一次。只读预览不会创建目录、调用 Docker 或更改服务。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="仅显示自动选择的地址和允许的来源")
    if parser.parse_args().check:
        print(json.dumps(detect(), ensure_ascii=False))
        return
    state = Path(os.getenv("PLAZA_STATE_ROOT", "/var/lib/nfc-agent-plaza"))
    with (state / ".deploy.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        refresh(state / "lan/public")


if __name__ == "__main__":
    try:
        main()
    except (ValueError, OSError, subprocess.SubprocessError) as error:
        raise SystemExit(f"门店入口未就绪，稍后重试。{error}") from error
