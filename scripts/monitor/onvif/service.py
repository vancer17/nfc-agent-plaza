"""门店 ONVIF 只读入口。按实际监听端口隔离虚拟设备，不依赖代理头或外部地址。"""

import argparse
import json
import logging
import signal
import threading
from collections.abc import Callable
from ipaddress import IPv4Network
from pathlib import Path
from uuid import uuid4
from xml.etree import ElementTree as ET

from defusedxml.common import DefusedXmlException
from defusedxml.ElementTree import fromstring

from . import device, discovery, media
from .model import Device

# 只在 SOAP 1.2 封装中处理一次操作，WS-Addressing 消息标识仅用于关联响应。
_SOAP = "http://www.w3.org/2003/05/soap-envelope"
_S = "{" + _SOAP + "}"
_A = "http://www.w3.org/2005/08/addressing"
_HEADERS = [
    ("Content-Type", "application/soap+xml; charset=utf-8"),
    ("Cache-Control", "no-store"),
]
_LOG = logging.getLogger("plaza.onvif")
for prefix, ns in (
    ("s", _SOAP),
    ("a", _A),
    ("tds", device.DEVICE),
    ("trt", media.MEDIA1),
    ("tr2", media.MEDIA2),
    ("tt", "http://www.onvif.org/ver10/schema"),
):
    ET.register_namespace(prefix, ns)


def parse(raw: bytes) -> tuple[ET.Element | None, ET.Element]:
    """拒绝 DTD、实体、重复信封字段和嵌套请求，入口另有限制报文大小。"""
    try:
        root = fromstring(raw, forbid_dtd=True)
    except LookupError as exc:
        raise ValueError("不支持的 XML 编码") from exc
    if root.tag != _S + "Envelope" or len(root) > 2:
        raise ValueError
    header = root.find(_S + "Header")
    (body,) = root.findall(_S + "Body")
    (request,) = list(body)
    if len(root) != 1 + int(header is not None) or len(request) > 128:
        raise ValueError
    return header, request


def envelope(body: ET.Element, header: ET.Element | None, action: str) -> bytes:
    """响应带地址头的客户端并保留请求关联，不发起外部回调。"""
    root = ET.Element(_S + "Envelope")
    if header is not None:
        for uri in (_A, "http://schemas.xmlsoap.org/ws/2004/08/addressing"):
            ns = "{" + uri + "}"
            token = header.findtext(ns + "MessageID")
            if token and len(token) <= 256:
                dest = ET.SubElement(root, _S + "Header")
                device.fields(
                    dest, ns, Action=action, MessageID=uuid4().urn, RelatesTo=token
                )
                break
    ET.SubElement(root, _S + "Body").append(body)
    return ET.tostring(root, encoding="utf-8", xml_declaration=True)


def fault(code: str) -> ET.Element:
    """只发送固定的协议级错误，不反射提交的 XML、口令或内部异常。"""
    node = ET.Element(_S + "Fault", {"xmlns:ter": "http://www.onvif.org/ver10/error"})
    block = ET.SubElement(node, _S + "Code")
    device.fields(block, _S, Value="s:Sender")
    device.fields(ET.SubElement(block, _S + "Subcode"), _S, Value="ter:" + code)
    reason = ET.SubElement(node, _S + "Reason")
    ET.SubElement(reason, _S + "Text", {"xml:lang": "en"}).text = code
    return node


class Application:
    """仅通过独立的设备和媒体服务路径接受 SOAP POST。"""

    def __init__(self, devices: list[Device]) -> None:
        """将接入端口固定到独立设备，验证部署映射不冲突。"""
        self.ports = {str(d.port): d for d in devices}
        if (
            not devices
            or len(self.ports) != len(devices)
            or len({d.uuid for d in devices}) != len(devices)
            or len({d.camera for d in devices}) != len(devices)
            or len({d.host for d in devices}) != 1
        ):
            raise ValueError("设备身份重复")

    def __call__(self, env: dict, start: Callable) -> list[bytes]:
        """按来源和命名空间分派只读操作，忽略旧客户端可能携带的 HTTP 或 WSSE 登录信息。"""
        sender = env["REMOTE_ADDR"]
        d = self.ports.get(env["SERVER_PORT"])
        path = env["PATH_INFO"]
        if d is None or not d.permits(sender):
            start("403 Forbidden", [])
            return []
        if env["REQUEST_METHOD"] != "POST":
            start("405 Method Not Allowed", [("Allow", "POST")])
            return []
        header = None
        try:
            length = int(env.get("CONTENT_LENGTH") or 0)
            if not 0 < length <= 65536:
                raise ValueError
            header, req = parse(env["wsgi.input"].read(length))
            namespace, method = req.tag[1:].split("}", 1)
            if not any(
                path == f"/onvif/{kind}_service" and namespace == ns
                for kind, ns in device.SERVICES.items()
            ):
                raise NotImplementedError
            body = (
                device.respond(d, req)
                if namespace == device.DEVICE
                else media.respond(d, req)
            )
        except (ValueError, ET.ParseError, DefusedXmlException):
            status, body = "400 Bad Request", fault("InvalidArgVal")
        except NotImplementedError:
            status, body = "400 Bad Request", fault("ActionNotSupported")
        else:
            start("200 OK", _HEADERS)
            return [envelope(body, header, namespace + "/" + method + "Response")]
        start(status, _HEADERS)
        return [envelope(body, header, _A + "/fault")]


def serve(config: Path) -> None:
    """加载 systemd 投递的最小配置，HTTP 和组播同时存活才维持进程。"""
    from waitress import create_server

    info = json.loads(config.read_bytes())
    allowed = tuple(IPv4Network(x) for x in info["allowed"])
    devices = [
        Device(**entry, host=info["host"], rtsp_port=info["rtsp_port"], allowed=allowed)
        for entry in info["devices"]
    ]
    if {d.camera for d in devices} != {"area", "door"}:
        raise ValueError("固定机位不完整")
    app = Application(devices)
    stop = threading.Event()
    for sig in (signal.SIGTERM, signal.SIGINT):
        signal.signal(sig, lambda *_: stop.set())
    server = create_server(
        app,
        listen=" ".join(f"{d.host}:{d.port}" for d in devices),
        threads=4,
        connection_limit=48,
        channel_timeout=12,
        cleanup_interval=3,
        max_request_header_size=16384,
        max_request_body_size=65536,
        expose_tracebacks=False,
        clear_untrusted_proxy_headers=True,
    )

    def run_http() -> None:
        """若 HTTP 分发器意外退出，通知发现模块下线，由 systemd 重建服务。"""
        try:
            server.run()
        finally:
            stop.set()

    worker = threading.Thread(target=run_http, daemon=True)
    worker.start()
    try:
        discovery.run(devices, stop)
    finally:
        server.close()


if __name__ == "__main__":
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    logging.getLogger("waitress").disabled = True
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    args = parser.parse_args()
    try:
        serve(args.config)
    except (
        OSError,
        ValueError,
        TypeError,
        KeyError,
        RuntimeError,
        ImportError,
    ) as error:
        _LOG.error("启动或运行失败 %s", type(error).__name__)
        raise SystemExit(1) from None
