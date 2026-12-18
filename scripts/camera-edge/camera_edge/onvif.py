"""仅实现 ONVIF Media 1 的单设备拉流协商，不做发现、设备控制或跨主机跳转。"""

import hashlib
import secrets
from base64 import b64encode
from datetime import UTC, datetime
from http.client import HTTPConnection, HTTPException, HTTPSConnection
from urllib.parse import SplitResult
from xml.etree import ElementTree as XML
from xml.sax.saxutils import escape

# SOAP 1.2 与 ONVIF Media 1 的响应命名空间。
_SOAP = "http://www.w3.org/2003/05/soap-envelope"
_MEDIA = "http://www.onvif.org/ver10/media/wsdl"
_SCHEMA = "http://www.onvif.org/ver10/schema"
# WS-Security UsernameToken 约定使用的命名空间根路径。
_WSS = "http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-"
# 限制单次设备返回的媒体元数据体积。
_MAX_BODY = 1024 * 1024


def _security(user: str, password: str) -> str:
    """按 UsernameToken Profile 生成一次性摘要。无认证的设备省略此头。"""
    if not user:
        return ""
    nonce = secrets.token_bytes(20)
    created = datetime.now(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")
    digest = hashlib.sha1(nonce + created.encode() + password.encode()).digest()
    return (
        f'<w:Security xmlns:w="{_WSS}wssecurity-secext-1.0.xsd" xmlns:u="{_WSS}wssecurity-utility-1.0.xsd">'
        f"<w:UsernameToken><w:Username>{escape(user)}</w:Username>"
        f'<w:Password Type="{_WSS}username-token-profile-1.0#PasswordDigest">{b64encode(digest).decode()}</w:Password>'
        f'<w:Nonce EncodingType="{_WSS}soap-message-security-1.0#Base64Binary">{b64encode(nonce).decode()}</w:Nonce>'
        f"<u:Created>{created}</u:Created></w:UsernameToken></w:Security>"
    )


def _request(media: SplitResult, operation: str, payload: str, user: str, password: str) -> XML.Element:
    """在指定地址执行单次 SOAP 请求，禁用重定向、实体声明和无界响应。"""
    envelope = (
        f'<s:Envelope xmlns:s="{_SOAP}" xmlns:m="{_MEDIA}" xmlns:t="{_SCHEMA}">'
        f"<s:Header>{_security(user, password)}</s:Header>"
        f"<s:Body><m:{operation}>{payload}</m:{operation}></s:Body></s:Envelope>"
    )
    client = HTTPSConnection if media.scheme == "https" else HTTPConnection
    conn = client(media.hostname or "", media.port, timeout=4)
    try:
        headers = {"Content-Type": f'application/soap+xml; charset=utf-8; action="{_MEDIA}/{operation}"'}
        conn.request("POST", media.path, body=envelope.encode(), headers=headers)
        response = conn.getresponse()
        if response.status in (401, 403):
            raise PermissionError("ONVIF 认证失败")
        if response.status not in (200, 400, 500):
            raise ValueError
        text = response.read(_MAX_BODY + 1)
        if len(text) > _MAX_BODY or b"<!DOCTYPE" in text or b"\x00" in text:
            raise ValueError
        root = XML.fromstring(text.decode("utf-8-sig"))
        body = root.find(f"{{{_SOAP}}}Body")
        if root.tag != f"{{{_SOAP}}}Envelope" or body is None or len(body) != 1:
            raise ValueError
        result = body[0]
        if result.tag == f"{{{_SOAP}}}Fault":
            for code in result.iter(f"{{{_SOAP}}}Value"):
                if (code.text or "").strip().split(":")[-1] in ("NotAuthorized", "FailedAuthentication", "InvalidSecurityToken"):
                    raise PermissionError("ONVIF 认证失败")
        if response.status != 200 or result.tag != f"{{{_MEDIA}}}{operation}Response":
            raise ValueError
        return result
    except PermissionError:
        raise PermissionError("ONVIF 认证失败") from None
    except (OSError, HTTPException, ValueError, XML.ParseError):
        raise OSError("ONVIF 媒体服务不可用或响应不完整") from None
    finally:
        conn.close()


def stream_uri(media: SplitResult, profile: str, user: str, password: str) -> str:
    """按指定配置令牌唯一选择一路视频，返回待上层校验目标范围的 RTSP URI。"""
    profiles = _request(media, "GetProfiles", "", user, password)
    if sum(p.get("token") == profile for p in profiles.findall(f"{{{_MEDIA}}}Profiles")) != 1:
        raise OSError("ONVIF 配置令牌缺失或重复")
    query = (
        "<m:StreamSetup><t:Stream>RTP-Unicast</t:Stream>"
        "<t:Transport><t:Protocol>RTSP</t:Protocol></t:Transport></m:StreamSetup>"
        f"<m:ProfileToken>{escape(profile)}</m:ProfileToken>"
    )
    result = _request(media, "GetStreamUri", query, user, password)
    uris = result.findall(f"{{{_MEDIA}}}MediaUri/{{{_SCHEMA}}}Uri")
    if len(uris) != 1 or not uris[0].text:
        raise OSError("ONVIF 未返回唯一媒体地址")
    return uris[0].text.strip()
