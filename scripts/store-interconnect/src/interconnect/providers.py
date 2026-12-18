"""P2-R0 邮箱接入前检查。

以服务商枚举统一定义账号域名及隐式 TLS 端点，避免从邮箱或邀请中读取任意服务器。
只检查登录前的 IMAP CAPABILITY 与 SMTP EHLO，不提交身份凭据或邮件内容。
返回值仅包含固定能力标志、TLS 版本及故障分类，供操作入口决定下一步验证方式。
"""

from __future__ import annotations

import imaplib
import re
import smtplib
import socket
import ssl
from enum import Enum
from typing import Literal

_SOCKET_TIMEOUT = 6.0


class Provider(str, Enum):
    """限定本轮试验可选的邮箱服务商，收发端点与地址校验共用同一域名。"""

    QQ = "qq"  #: 腾讯 QQ 邮箱
    NETEASE = "163"  #: 网易 163 邮箱

    @property
    def domain(self) -> str:
        """获取该服务商在试点中接受的账号域名。

        :return: 小写 ASCII 域名。
        """
        return f"{self.value}.com"

    @property
    def imap_host(self) -> str:
        """派生收信端点，供检查和实际账号设置共用。

        :return: 用于连接及证书校验的主机名。
        """
        return f"imap.{self.domain}"

    @property
    def smtp_host(self) -> str:
        """派生发信端点，供检查和实际账号设置共用。

        :return: 用于连接及证书校验的主机名。
        """
        return f"smtp.{self.domain}"

    @property
    def imap_port(self) -> int:
        """选择 IMAP 隐式 TLS 端口。

        :return: IMAPS 的标准收信端口。
        """
        return 993

    @property
    def smtp_port(self) -> int:
        """选择 SMTP 隐式 TLS 端口。

        :return: 加密邮件提交的标准端口。
        """
        return 465

    def validate_address(self, address: str) -> str:
        """在配置前限制为该服务商的单个常规邮箱，保留本地部分的大小写。

        :param address: 用户提供的纯邮箱地址。
        :return: 域名规范化后的账号。
        :raises ValueError: 域名不匹配或包含多地址、控制字符等非法内容。
        """
        local, _, domain = address.partition("@")
        if (
            not address.isascii()
            or domain.lower() != self.domain
            or len(local) > 64
            or not re.fullmatch(r"[A-Za-z0-9_+-]+(?:\.[A-Za-z0-9_+-]+)*", local)
        ):
            raise ValueError(f"请使用单个 @{self.domain} 邮箱地址")
        return f"{local}@{self.domain}"


def _tls_version(connection: socket.socket | None) -> str:
    """保证能力摘要来自已经完成握手的加密连接。

    :param connection: 标准库客户端的底层套接字。
    :return: 实际协商的 TLS 版本。
    :raises ssl.SSLError: 无法确认加密连接。
    """
    if isinstance(connection, ssl.SSLSocket):
        version = connection.version()
        if version:
            return version
    raise ssl.SSLError("无法确认 TLS 版本")


def _check(provider: Provider, protocol: Literal["imap", "smtp"]) -> dict[str, object]:
    """通过系统信任库及主机名校验证书，按协议隔离单个端点的故障。

    :param provider: 试点服务商。
    :param protocol: 待检查的收信或发信协议。
    :return: 登录前声明的能力，或不包含服务器原文的失败分类。
    """
    try:
        context = ssl.create_default_context()
        if protocol == "imap":
            with imaplib.IMAP4_SSL(
                provider.imap_host,
                provider.imap_port,
                ssl_context=context,
                timeout=_SOCKET_TIMEOUT,
            ) as inbox:
                # imaplib 在建立会话时已发出 CAPABILITY。部分服务商会在登录后变更清单。
                return {
                    "ok": True,
                    "tls": _tls_version(inbox.sock),
                    "idle_advertised": "IDLE" in inbox.capabilities,
                    "id_advertised": "ID" in inbox.capabilities,
                }
        with smtplib.SMTP_SSL(
            provider.smtp_host,
            provider.smtp_port,
            local_hostname="localhost",
            context=context,
            timeout=_SOCKET_TIMEOUT,
        ) as outbox:
            code, _ = outbox.ehlo()
            if code != 250:
                return {"ok": False, "error": "protocol"}
            return {
                "ok": True,
                "tls": _tls_version(outbox.sock),
                "auth_advertised": outbox.has_extn("auth"),
            }
    except ssl.SSLCertVerificationError:
        cause = "certificate"
    except ssl.SSLError:
        cause = "tls"
    except socket.gaierror:
        cause = "dns"
    except TimeoutError:
        cause = "timeout"
    except (imaplib.IMAP4.error, smtplib.SMTPException, UnicodeError):
        cause = "protocol"
    except OSError:
        cause = "connection"
    return {"ok": False, "error": cause}


def probe(provider: Provider) -> dict[str, object]:
    """分别探测收发端点，不能据此认定已经授权、可投递或已进入 IDLE。

    :param provider: 待验证的邮箱服务商。
    :return: 可直接序列化的登录前探测摘要。
    """
    return {
        "provider": provider.value,
        "imap": _check(provider, "imap"),
        "smtp": _check(provider, "smtp"),
    }
