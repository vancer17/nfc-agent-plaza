"""服务商登录后的能力验收，只读打开收件箱，不下载邮件，不生成投递请求。

由 IMAPClient 发起 IDLE，真实互投使用独立的只读收件流程。
认证失败时只汇总失败阶段，禁止把服务商响应或账号写入报告。
"""

import imaplib
import smtplib
import ssl

from imapclient import IMAPClient

from .credentials import Account


def authenticate(account: Account) -> dict[str, object]:
    """验证收发权限并真正执行一次 IDLE 与 DONE，不依赖登录前能力推断。

    :param account: 本轮明确授权的独立邮箱。
    :return: 不含账号信息的分阶段结果。认证被拒绝后不重复试密。
    """
    provider = account.provider
    result: dict[str, object] = {
        "provider": provider.value,
        "imap": False,
        "smtp": False,
        "idle": False,
    }
    context = ssl.create_default_context()
    stage = "imap_tls"
    try:
        with IMAPClient(
            provider.imap_host,
            provider.imap_port,
            ssl=True,
            ssl_context=context,
            timeout=12,
        ) as client:
            stage = "imap_login"
            client.login(account.address, account.secret)
            stage = "imap_capability"
            if client.has_capability("ID"):
                client.id_({"name": "AI Store Interconnect", "version": "P2-R0"})
            stage = "inbox_readonly"
            client.select_folder("INBOX", readonly=True)
            result["imap"] = True
            result["idle_advertised"] = client.has_capability("IDLE")
            if result["idle_advertised"]:
                stage = "idle"
                client.idle()
                try:
                    client.idle_check(timeout=0.5)
                finally:
                    client.idle_done()
                result["idle"] = True
        stage = "smtp_tls"
        with smtplib.SMTP_SSL(
            provider.smtp_host,
            provider.smtp_port,
            local_hostname="localhost",
            context=context,
            timeout=12,
        ) as client_out:
            stage = "smtp_login"
            client_out.login(account.address, account.secret)
            result["smtp"] = True
    except (imaplib.IMAP4.error, smtplib.SMTPException, OSError, ValueError) as error:
        result.update(failed=stage, reason=type(error).__name__)
    return result
