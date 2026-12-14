"""A2 发布前检查。只做 DNS、TLS、连镜登录和分镜估价，不创建付费任务。"""
import argparse
from http.client import HTTPConnection, HTTPException
from ipaddress import ip_address
import json
import os
from pathlib import Path
import socket
import ssl
from urllib.parse import urlsplit


DEFAULT_HOSTS = ["dashscope.aliyuncs.com"]


def check_host(host: str) -> None:
    """检查裸域名，避免请求或输出下载链接中的签名。"""
    if not host or any(c not in "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789.-" for c in host):
        raise SystemExit("请仅传入域名，勿传入链接、端口或签名参数。")
    # 与连镜一样检查所有解析结果。仅能通过 IPv4 连上时也要发现异常的 AAAA。
    answers = {ip_address(a[4][0]) for a in socket.getaddrinfo(
        host, 443, family=socket.AF_UNSPEC, type=socket.SOCK_STREAM)}
    if not answers or any(not ip.is_global or ip.is_multicast for ip in answers):
        raise SystemExit(f"{host} 存在非公网解析或无记录，请检查 A、AAAA 和代理的 fake-ip-filter。")
    context = ssl.create_default_context()
    for ip in sorted(answers, key=lambda addr: addr.version):
        try:
            with socket.create_connection((str(ip), 443), timeout=5) as conn:
                with context.wrap_socket(conn, server_hostname=host):
                    print(f"{host} 已检查 {len(answers)} 个地址，TLS 验证通过")
                    return
        except OSError:
            continue
    raise SystemExit(f"{host} TLS 连接失败，请检查网络和证书。")


def check_lianjing(path):
    cfg = {}
    for line in Path(path).expanduser().read_text().splitlines():
        key, sep, value = line.partition("=")
        if sep and key.strip().startswith("A2_LIANJING_"):
            cfg[key.strip()] = value.strip().strip("\"'")
    cfg.update({k: v for k, v in os.environ.items() if k.startswith("A2_LIANJING_") and v})
    base = urlsplit(cfg["A2_LIANJING_BASE_URL"])
    if base.scheme != "http" or base.hostname not in ("127.0.0.1", "::1") or base.path.rstrip("/") != "/api/v1":
        raise SystemExit("请使用本机连镜的 HTTP 回环地址和 /api/v1 路径。")
    headers = {"Content-Type": "application/json"}

    def call(route, body=None):
        conn = HTTPConnection(base.hostname, base.port, timeout=10)
        try:
            data = None if body is None else json.dumps(body)
            conn.request("GET" if data is None else "POST", route, data, headers)
            response = conn.getresponse()
            if response.status != 200:
                raise SystemExit(f"连镜 {route} 返回 HTTP {response.status}")
            result = json.load(response)
            if result.get("code") != 0:
                raise SystemExit(f"连镜 {route} 业务检查失败")
            return result["data"]
        finally:
            conn.close()

    if call("/health")["status"] != "ok":
        raise SystemExit("连镜服务未就绪。")
    login = call("/api/v1/auth/login", {"username": cfg["A2_LIANJING_USERNAME"],
                                       "password": cfg["A2_LIANJING_PASSWORD"]})
    headers["Authorization"] = "Bearer " + login["token"]
    options = call("/api/v1/marketing/options")
    if not (options.get("visit_text") and options.get("project_idempotency")):
        raise SystemExit("连镜缺少无图创作或幂等建单能力，请核对部署版本。")
    for roles in ([], ["subject"]):
        settings = {
            "creative_mode": "visit_diary", "description": "美食特写", "reference_roles": roles,
            "platform": "generic", "language": "zh", "auto_count": 1, "angles": [],
            "video_model": cfg.get("A2_LIANJING_VIDEO_MODEL") or "wan3.0-video",
            "text_model": cfg.get("A2_LIANJING_TEXT_MODEL") or "a2-vision",
        }
        quote = call("/api/v1/marketing/quote", {"settings": settings})
        if not roles and quote["steps"][0]["credits"] != 0:
            raise SystemExit("无图分镜不应计入图片分析费用。")
        print(f"{len(roles)} 张参考图的分镜估价通过，预计 {quote['credits']} 积分")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env", default=os.getenv("A2_LIANJING_ENV_FILE") or
                        "~/.config/nfc-agent-plaza/lianjing.env")
    parser.add_argument("hosts", nargs="*", help="默认检查百炼 API 域名。可指定一组域名覆盖默认值，勿传入链接或签名参数")
    args = parser.parse_args()
    try:
        for hostname in args.hosts or DEFAULT_HOSTS:
            check_host(hostname)
        check_lianjing(args.env)
    except (OSError, HTTPException, ValueError, KeyError, TypeError, IndexError, AttributeError) as exc:
        raise SystemExit(f"检查失败（{type(exc).__name__}），请核对本机服务、网络和账号配置。") from None
