"""随门店网卡调整监控。保留现场登记，只有在原授权网络内才恢复既有的只读视频出口。"""

import argparse
import hashlib
import json
import logging
import os
import re
import subprocess
import time
from dataclasses import dataclass
from ipaddress import IPv4Address, IPv4Interface, IPv4Network
from pathlib import Path
from tempfile import NamedTemporaryFile

from .lan import ERRORS, ROOT, detect

DATA = Path("/var/lib/plaza-q1")
PRIVATE = DATA / "lan/monitor"
HOME = PRIVATE / "home.json"
LIVE = ("monitor-gateway", "monitor-device-manager")
EXPORTS = ("monitor-lan-rtsp", "monitor-onvif")


@dataclass(frozen=True)
class Site:
    """IP、掩码或默认网关变化，都要重新核对设备授权。"""
    lan: IPv4Interface
    identity: str


def router_id(device: str, lan: IPv4Interface) -> str:
    """仅核对本机路由表中的直连网关。不可确认时不使用旧授权，不影响 HTTP 访问。"""
    routes = subprocess.check_output(["ip", "-4", "route", "show", "dev", device], timeout=3, text=True)
    routers = set(re.findall(r"^default via ([0-9.]+)\s", routes, re.MULTILINE))
    if len(routers) != 1:
        return ""
    router = routers.pop()
    if IPv4Address(router) not in lan.network:
        return ""
    # 内核已经确认网关可达时复用邻居表，避免周期性广播。
    neighbors = subprocess.check_output(["ip", "-4", "neigh", "show", "dev", device], timeout=3, text=True)
    for line in neighbors.splitlines():
        fields = line.split()
        if (len(fields) >= 4 and fields[:2] == [router, "lladdr"] and fields[-1] == "REACHABLE"
                and re.fullmatch(r"(?:[0-9a-fA-F]{2}:){5}[0-9a-fA-F]{2}", fields[2])):
            return hashlib.sha256(fields[2].lower().encode()).hexdigest()
    reply = subprocess.run(["arping", "-f", "-c", "1", "-w", "1", "-I", device, router],
                           text=True, capture_output=True, timeout=3)
    mac = re.search(r"\[([0-9a-fA-F]{2}(?::[0-9a-fA-F]{2}){5})\]", reply.stdout)
    if reply.returncode or not mac:
        return ""
    return hashlib.sha256(mac[1].lower().encode()).hexdigest()


def current() -> Site:
    """沿用顾客入口同一网卡与私网校验。"""
    lan = detect()
    return Site(lan, router_id(os.environ.get("PLAZA_LAN_INTERFACE", "eth0"), lan))


def enroll(site: Site) -> None:
    """仅在获授权的原门店首次执行，不能因启动或换网而更改原登记的归属。"""
    if not site.identity:
        raise ValueError("未识别原门店网关，请确认网线和 DHCP")
    PRIVATE.mkdir(mode=0o700, parents=True, exist_ok=True)
    with HOME.open("x") as file:
        json.dump({"network": str(site.lan.network), "id": site.identity}, file)


def project_exports(site: Site) -> None:
    """从原有模板生成独立的运行文件。只改地址，禁止扩展原有读者范围。"""
    for name, key in (("lan/mediamtx.json", "rtspAddress"), ("onvif/devices.json", "host")):
        config = json.loads((DATA / "runtime" / name).read_text())
        readers = ([net for user in config["authInternalUsers"] for net in user["ips"]]
                   if key == "rtspAddress" else config["allowed"])
        if not readers or any(not IPv4Network(net).subnet_of(site.lan.network) for net in readers):
            raise ValueError("共享读者不在原授权网段内")
        config[key] = (f"{site.lan.ip}:{int(config[key].rsplit(':', 1)[-1])}"
                       if key == "rtspAddress" else str(site.lan.ip))
        target = PRIVATE / name
        target.parent.mkdir(mode=0o700, exist_ok=True)
        os.chown(target.parent, 1000, 1000)
        with NamedTemporaryFile("w", dir=target.parent, delete=False) as file:
            json.dump(config, file)
            os.fchown(file.fileno(), 1000, 1000)
        os.replace(file.name, target)


def compose(services: tuple[str, ...], settings: dict[str, str] | None = None) -> None:
    """限制在独立的四个监控服务内。不要在换址时重建业务容器或重跑初始化。"""
    action = (["up", "-d", "--no-build", "--no-deps", "--pull", "never", "--wait",
               "--wait-timeout", "40"] if settings else ["stop", "--timeout", "5"])
    subprocess.run(["docker", "compose", "--profile", "lan-monitor", *action, *services],
                   cwd=ROOT, env={**os.environ, **(settings or {})}, check=True, timeout=80,
                   stdout=subprocess.DEVNULL)


def activate(site: Site) -> tuple[str, ...]:
    """当前地址始终可用于已登录的预览及设备发现。原有共享按授权网段和网关核验。"""
    home = json.loads(HOME.read_text())
    authorized = bool(site.identity and site.identity == home["id"] and str(site.lan.network) == home["network"])
    if not authorized:
        compose(EXPORTS)
    settings = {"PLAZA_MONITOR_BIND": str(site.lan.ip), "PLAZA_MONITOR_NETWORK_ID": site.identity,
                "PLAZA_MONITOR_HOME_NETWORK": home["network"], "PLAZA_MONITOR_HOME_ID": home["id"]}
    compose(LIVE, settings)
    if authorized:
        project_exports(site)
        compose(EXPORTS, settings)
    if current() != site:
        raise ValueError("启动期间监控网络已变化")
    logging.info("监控已启用 %s，原有共享%s", site.lan, "可用" if authorized else "暂停")
    return LIVE + EXPORTS if authorized else LIVE


def running(services: tuple[str, ...]) -> bool:
    """处理 Docker 晚启动或单独重启，正常运行时不重复执行 Compose。"""
    names = ["plaza-q1-" + service + "-1" for service in services]
    result = subprocess.run(["docker", "inspect", "--format", "{{.State.Running}}", *names],
                            capture_output=True, text=True, timeout=5)
    return result.returncode == 0 and result.stdout.split() == ["true"] * len(names)


def watch() -> None:
    """与顾客 Web 网关独立重试。失去地址立即停止对外监听和旧网络取流。"""
    previous = None
    initialized = False
    check_at = 0.
    services = LIVE
    while True:
        try:
            try:
                site = current()
            except ERRORS:
                site = None
            if not initialized or site != previous:
                if not site or previous:
                    compose(EXPORTS + LIVE)
                if site:
                    services = activate(site)
                previous, initialized = site, True
                check_at = time.monotonic() + 30
            elif site and time.monotonic() >= check_at:
                if not running(services):
                    services = activate(site)
                check_at = time.monotonic() + 30
        except (*ERRORS, KeyError, TypeError) as error:
            initialized = False
            logging.warning("监控网络等待重试，%s", error)
        time.sleep(5)


def main() -> None:
    """供安装步骤和 OpenRC 使用。"""
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    action = parser.add_mutually_exclusive_group()
    action.add_argument("--enroll", action="store_true")
    action.add_argument("--stop", action="store_true")
    args = parser.parse_args()
    logging.basicConfig(level=logging.INFO)
    if args.enroll:
        enroll(current())
    elif args.stop:
        compose(EXPORTS + LIVE)
    else:
        watch()


if __name__ == "__main__":
    main()
