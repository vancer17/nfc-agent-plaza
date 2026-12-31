"""Q1 门店 HTTP 入口。只跟踪指定网卡，换址时只更新网关，工作台从只读目录获取分享地址。"""

import argparse
import hashlib
import logging
import os
import re
import subprocess
import time
from http.client import HTTPConnection, HTTPException
from ipaddress import IPv4Interface
from pathlib import Path
from tempfile import NamedTemporaryFile

from scripts.deploy.lan_gateway import select_lan

ROOT = Path(__file__).resolve().parents[2]
ORIGIN = Path("/var/lib/plaza-q1/lan/public/origin")
ERRORS = (OSError, ValueError, subprocess.SubprocessError)


def parse_address(device: str, flags: int, carrier: bool, output: str) -> IPv4Interface:
    """适配 BusyBox 的单行输出，复用门店网关对单一私网地址与掩码的校验。"""
    if not carrier or flags & 3 != 3:
        raise ValueError("门店网卡尚未连通")
    addresses = []
    for line in output.splitlines():
        fields = line.split()
        if len(fields) < 4 or fields[1] != device or fields[2] != "inet":
            continue
        if {"tentative", "deprecated", "dadfailed"}.intersection(fields):
            continue
        ip = IPv4Interface(fields[3])
        addresses.append({"family": "inet", "scope": "global", "local": str(ip.ip),
                          "prefixlen": ip.network.prefixlen})
    return select_lan([], [{"ifname": device, "flags": ["UP", "BROADCAST", "LOWER_UP"],
                            "addr_info": addresses}], device)


def detect() -> IPv4Interface:
    """从网线状态和内核地址表读取当前地址，无需默认路由或外网。"""
    device = os.getenv("PLAZA_LAN_INTERFACE", "eth0")
    if not re.fullmatch(r"[a-zA-Z][a-zA-Z0-9_.-]{0,14}", device):
        raise ValueError("门店网卡名称无效")
    link = Path("/sys/class/net") / device
    flags = int((link / "flags").read_text(), 16)
    carrier = (link / "carrier").read_text().strip() == "1"
    output = subprocess.check_output(["ip", "-o", "-4", "address", "show", "dev", device,
                                      "scope", "global"], text=True, timeout=3)
    return parse_address(device, flags, carrier, output)


def compose(lan: IPv4Interface | None) -> None:
    """参数为空时只停止本项目的门店入口，占位地址不用于启动。"""
    env = dict(os.environ, PLAZA_LAN_IP=str(lan.ip) if lan else "127.0.0.1",
               PLAZA_LAN_CIDR=str(lan.network) if lan else "127.0.0.1/32",
               PLAZA_LAN_CONFIG_SHA=hashlib.sha256((ROOT / "Caddyfile").read_bytes()).hexdigest())
    action = (["up", "-d", "--no-build", "--pull", "never", "--wait", "--wait-timeout", "20"]
              if lan else ["stop", "--timeout", "5"])
    subprocess.run(["docker", "compose", "--env-file", "/dev/null", "-p", "plaza-q1-entry",
                    "-f", str(ROOT / "compose.lan.yaml"), *action, "gateway"],
                   env=env, check=True, timeout=40, stdout=subprocess.DEVNULL)


def ready(lan: IPv4Interface) -> bool:
    """探测 Caddy 自身，避免向门店页面发送访问统计或触发业务。"""
    conn = HTTPConnection(str(lan.ip), timeout=2)
    try:
        conn.request("GET", "/_gateway/ready")
        return conn.getresponse().status == 204
    except (OSError, HTTPException):
        return False
    finally:
        conn.close()


def withdraw() -> None:
    """失去有效地址时撤下分享链接，停止旧网关。"""
    ORIGIN.unlink(missing_ok=True)
    compose(None)


def refresh(previous: IPv4Interface | None, *, startup: bool = False) -> IPv4Interface | None:
    """按完整网卡前缀比较，包括 IP 相同而掩码变化的情形。"""
    try:
        lan = detect()
    except ERRORS:
        if startup or previous is not None or ORIGIN.exists():
            withdraw()
        return None
    url = f"http://{lan.ip}\n"
    if previous == lan and ORIGIN.is_file() and ORIGIN.read_text() == url and ready(lan):
        return lan
    ORIGIN.unlink(missing_ok=True)
    try:
        compose(lan)
        if detect() != lan or not ready(lan):
            raise ValueError("门店入口尚未稳定")
        with NamedTemporaryFile("w", dir=ORIGIN.parent, delete=False) as file:
            file.write(url)
            os.fchmod(file.fileno(), 0o644)
        os.replace(file.name, ORIGIN)
        logging.info("门店入口已更新为 %s，允许来源 %s", url.strip(), lan.network)
        return lan
    except ERRORS:
        withdraw()
        raise


def main() -> None:
    """OpenRC 监督常驻进程，Docker 或网卡晚于服务启动时自动恢复。"""
    parser = argparse.ArgumentParser(description=__doc__)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--check", action="store_true")
    group.add_argument("--stop", action="store_true")
    args = parser.parse_args()
    if args.check:
        print(detect())
        return
    if args.stop:
        withdraw()
        return
    logging.basicConfig(level=logging.INFO)
    ORIGIN.parent.mkdir(parents=True, exist_ok=True)
    ORIGIN.parent.chmod(0o755)
    previous = None
    startup = True
    while True:
        try:
            previous = refresh(previous, startup=startup)
            startup = False
        except ERRORS as error:
            startup = True
            logging.warning("门店入口等待重试，%s", error)
        time.sleep(5)


if __name__ == "__main__":
    main()
