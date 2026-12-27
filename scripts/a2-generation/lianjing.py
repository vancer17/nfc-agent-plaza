"""A2 连镜内部 API 与发布检查，仅允许本机直连。禁止转发口令、输出业务响应或调用生成接口。"""
from dataclasses import dataclass
from http.client import HTTPConnection, HTTPException
from ipaddress import ip_address
import json
from pathlib import Path
import socket
import ssl
from urllib.parse import urlsplit


class SetupError(Exception):
    """可以向部署人员展示的错误，不含请求正文、响应正文和凭据。"""


def local_env(path: str) -> dict[str, str]:
    """读取原裸机安装器的文件，保留既有简单引号语义；容器由入口严格读取挂载文件。"""
    values = {}
    for line in Path(path).expanduser().read_text(encoding="utf-8").splitlines():
        if line.strip() and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            values[key.strip()] = value.strip().strip("\"'")
    return values


@dataclass(frozen=True)
class Models:
    """已装配的连镜模型别名和百炼上游映射。仅裸机兼容入口使用原有默认值。"""

    text_alias: str
    video_alias: str
    vision_model: str
    video_model: str
    vision_url: str
    video_url: str


class Client:
    """每个内部账号使用独立的短生命周期会话，只连接回环地址，不通过代理或跟随重定向。"""

    def __init__(self, base: str, timeout: int = 10) -> None:
        """校验连镜 API 根路径，拒绝携带额外认证信息的地址。"""
        url = urlsplit(base)
        if (url.scheme != "http" or url.hostname not in ("127.0.0.1", "::1", "localhost")
                or not url.port or url.path.rstrip("/") != "/api/v1"
                or url.username is not None or url.query or url.fragment):
            raise SetupError("请使用连镜本机回环 HTTP 地址、端口和 /api/v1 路径。")
        self.host, self.port, self.timeout = url.hostname, url.port, timeout
        self.token = ""

    def call(self, method: str, route: str, body: dict | None = None, *, bootstrap: str = "") -> dict | list | None:
        """有界读取连镜响应，仅保留 HTTP 状态和已知路由用于定位错误。"""
        path = route if route == "/health" else "/api/v1" + route
        headers = {"Content-Type": "application/json"}
        if self.token:
            headers["Authorization"] = "Bearer " + self.token
        if bootstrap:
            headers["X-Plaza-Init"] = bootstrap
        conn = HTTPConnection(self.host, self.port, timeout=self.timeout)
        try:
            conn.request(method, path, None if body is None else json.dumps(body).encode(), headers)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                raise SetupError(f"连镜 {method} {route} 返回 HTTP {response.status}。")
            raw = response.read(2_097_153)
            if len(raw) > 2_097_152:
                raise SetupError("连镜响应过大。")
            reply = json.loads(raw)
            if not isinstance(reply, dict) or reply.get("code") != 0:
                raise SetupError(f"连镜 {method} {route} 业务检查失败。")
            return reply.get("data")
        except (OSError, HTTPException, ValueError) as exc:
            raise SetupError(f"连镜 {method} {route} 通信异常（{type(exc).__name__}）。") from None
        finally:
            conn.close()

    def health(self) -> None:
        """确认 HTTP 进程和数据库连接可用，不依赖外部 AI 网络。"""
        health = self.call("GET", "/health")
        if not isinstance(health, dict) or health.get("status") != "ok":
            raise SetupError("连镜服务未就绪。")

    def login(self, credentials: dict[str, str], role: str) -> None:
        """校验原有账号的口令和权限。登录失败不注册、不改密、不重置积分。"""
        try:
            data = self.call("POST", "/auth/login", credentials)
        except SetupError:
            raise SetupError(f"连镜 {role} 登录失败，请核对或恢复原凭据。") from None
        if not isinstance(data, dict) or data.get("role") != role or not data.get("token"):
            raise SetupError(f"连镜登录角色不是 {role}，请核对原账号。")
        self.token = data["token"]


def credentials(values: dict[str, str], admin: bool = False) -> dict[str, str]:
    """从独立密钥挂载提取指定账号，仅返回连镜登录参数。"""
    prefix = "A2_LIANJING_ADMIN_" if admin else "A2_LIANJING_"
    return {"username": values[prefix + "USERNAME"], "password": values[prefix + "PASSWORD"]}


def check_quotes(client: Client, text_alias: str, video_alias: str) -> None:
    """以普通账号核对幂等、无图和单图分镜报价及可用积分，不建项目、不请求上游。"""
    options = client.call("GET", "/marketing/options")
    if not isinstance(options, dict) or not (options.get("visit_text") and options.get("project_idempotency")):
        raise SetupError("连镜缺少无图创作或幂等建单能力，请核对部署版本。")
    # 报价接口在别名不存在时可能改用首个可用模型。核对普通账号实际可见的已启用模型及能力。
    catalog = client.call("GET", "/models")
    if not isinstance(catalog, list):
        raise SetupError("连镜模型清单无效。")
    enabled = {(row["kind"], row["key"]): row.get("capabilities") or {} for row in catalog}
    if not enabled.get(("agent", text_alias), {}).get("vision"):
        raise SetupError("连镜分镜模型未启用或缺少图片理解能力。")
    operations = enabled.get(("video", video_alias), {}).get("ops", [])
    if not {"t2v", "omni"}.issubset(operations):
        raise SetupError("连镜视频模型需要同时启用文字和多图生成能力。")
    balance = client.call("GET", "/credits")
    if not isinstance(balance, dict) or type(balance.get("available")) is not int or balance["available"] <= 0:
        raise SetupError("连镜普通服务账号无可用积分，请核对余额。")
    for roles in ([], ["subject"]):
        settings = {
            "creative_mode": "visit_diary", "description": "美食特写", "reference_roles": roles,
            "platform": "generic", "language": "zh", "auto_count": 1, "angles": [],
            "video_model": video_alias, "text_model": text_alias,
        }
        quote = client.call("POST", "/marketing/quote", {"settings": settings})
        if not isinstance(quote, dict) or type(quote.get("credits")) is not int or not quote.get("steps"):
            raise SetupError("连镜返回的分镜估价无效。")
        if not roles and quote["steps"][0]["credits"] != 0:
            raise SetupError("无图分镜不应计入图片分析费用。")
        if quote["credits"] < 0 or quote["credits"] > balance["available"]:
            raise SetupError("连镜服务账号剩余积分不足以提交分镜。")
        print(f"{len(roles)} 张参考图的分镜估价通过，预计 {quote['credits']} 积分")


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
