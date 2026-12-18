"""本机交互式试验授权。仅接受终端输入，默认一次性使用，开发者可显式保存到本机状态目录。

命令行、环境变量和回执不承载邮箱或口令。两个授权仅可用于专用测试账号互测。
"""

import getpass
import os
import stat
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path

from .providers import Provider


@dataclass(frozen=True)
class Account:
    """本机专用试验账号，禁止记录任何用户输入。"""

    provider: Provider
    address: str = field(repr=False)
    secret: str = field(repr=False)

    def __post_init__(self) -> None:
        """对输入和读取执行完全相同的校验，防止多地址和内容注入。"""
        self.provider.validate_address(self.address)
        if (
            not self.secret.isascii()
            or not self.secret.isalnum()
            or not 8 <= len(self.secret) <= 128
        ):
            raise ValueError("请输入客户端授权码，不要使用网页登录密码")


def runtime() -> Path:
    """校验调用者的私有运行目录，拒绝回退到项目、共享目录或磁盘。

    :return: 仅当前用户可访问的 Linux 运行目录。
    """
    path = Path("/run/user") / str(os.getuid())
    info = path.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise PermissionError("运行目录不安全")
    return path


def _path(saved: bool) -> Path:
    """选择一次性或本机授权目录并核对目录所有权。

    :param saved: 只有用户明确选择时才访问长期授权。
    :return: 固定的私有文件路径。
    """
    if not saved:
        return runtime() / "plaza-mail.grant"
    root = Path.home() / ".local/state/nfc-agent-plaza/p2-r0"
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = root.lstat()
    if (
        not stat.S_ISDIR(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_mode & 0o077
    ):
        raise PermissionError("授权目录权限错误")
    return root / "mail.auth"


def store(accounts: tuple[Account, Account], *, saved: bool) -> None:
    """独占创建配置，不覆盖已有授权。

    :param accounts: 已确认的两个账号。
    :param saved: 是否由开发者明确选择本机留存。
    """
    records: list[str] = []
    for provider, account in zip(Provider, accounts, strict=True):
        if account.provider != provider:
            raise ValueError("授权顺序不正确")
        records.extend((account.address, account.secret))
    with os.fdopen(
        os.open(_path(saved), os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w"
    ) as stream:
        stream.write("\n".join(records))


def authorize(saved: bool = False) -> None:
    """只在交互终端收集两个专用账号。

    :param saved: 保存授权以便下次显式发起本地测试。
    """
    if not sys.stdin.isatty() or not sys.stdout.isatty():
        raise PermissionError("请从本机交互终端授权")
    print("仅使用两个专用测试邮箱。外部收件箱只读，双方仅收发少量配对与建连测试邮件。")
    print("输入时均不回显。请使用 IMAP/SMTP 客户端授权码，勿输入登录密码。")
    if saved:
        print("将以明文保存到本机权限 0600 的私有文件，供开发测试复用。")

    def prompt(provider: Provider) -> Account:
        """获取并验证一个交互输入的账号。

        :param provider: 目标邮箱。
        :return: 已校验的账号。
        """
        address = provider.validate_address(
            getpass.getpass(f"{provider.domain} 完整邮箱地址：").strip()
        )
        code = getpass.getpass(f"{provider.domain} 客户端授权码：").replace(" ", "")
        return Account(provider, address, code)

    accounts = prompt(Provider.QQ), prompt(Provider.NETEASE)
    if input("确认仅在这两个测试邮箱之间互测，请输入 YES：").strip() != "YES":
        print("已取消。")
        return
    store(accounts, saved=saved)
    print("本机授权已就绪。")


def read_grant(saved: bool = False) -> tuple[Account, Account]:
    """仅一次性授权在读取前移除，长期授权须显式选择。

    :param saved: 是否读取本机长期授权。
    :return: 按服务商顺序排列的两份测试授权。
    """
    path = _path(saved)
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    ) as stream:
        info = os.fstat(stream.fileno())
        if (
            not stat.S_ISREG(info.st_mode)
            or info.st_uid != os.getuid()
            or info.st_mode & 0o077
            or info.st_nlink != 1
        ):
            raise PermissionError("授权文件权限错误")
        if not saved:
            path.unlink()
            if not 0 <= time.time() - info.st_mtime < 3600:
                raise PermissionError("授权已过期")
        first, secret, second, password = stream.read(1024).splitlines()
    return Account(Provider.QQ, first, secret), Account(
        Provider.NETEASE, second, password
    )
