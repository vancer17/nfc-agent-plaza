"""M0/M1 账户、操作时间与试验输入的唯一约束，发证和网络检查共用。"""

from __future__ import annotations

import csv
import io
import json
import os
import re
import secrets
import stat
import string
import tempfile
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Self

BEIJING = timezone(timedelta(hours=8))


def beijing_time() -> str:
    """返回带有北京时间偏移的发证或停用时间。"""
    return datetime.now(BEIJING).isoformat(timespec="milliseconds")


def read_file(path: Path, *, private: bool = False, limit: int = 16384) -> bytes:
    """限长读取普通文件，不跟随文件自身的符号链接。

    :param path: 待读文件。
    :param private: 私密输入必须仅当前用户可访问。
    :param limit: 输入字节上限。
    """
    with os.fdopen(
        os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb"
    ) as stream:
        meta = os.fstat(stream.fileno())
        if not stat.S_ISREG(meta.st_mode) or (
            private
            and (
                meta.st_uid != os.getuid() or meta.st_mode & 0o077 or meta.st_nlink != 1
            )
        ):
            raise PermissionError("文件权限不安全")
        data = stream.read(limit + 1)
        if len(data) > limit:
            raise ValueError("输入过长")
        return data


def write_file(path: Path, data: bytes, *, replace: bool = False) -> None:
    """先落盘再原子发布。外部指定的输出只允许新建或重试相同结果。

    :param path: 目标文件。
    :param data: 要写入的完整数据。
    :param replace: 仅允许内部固定状态文件执行替换。
    """
    fd, name = tempfile.mkstemp(dir=path.parent)
    try:
        with os.fdopen(fd, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(fd)
        if replace:
            os.replace(name, path)
        else:
            try:
                os.link(name, path)
            except FileExistsError:
                if read_file(path, private=True) != data:
                    raise
        parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        Path(name).unlink(missing_ok=True)


@dataclass(frozen=True)
class Account:
    """每个受测节点持有一个独占的实验账户。"""

    username: str = field(repr=False)
    password: str = field(repr=False)

    def __post_init__(self) -> None:
        """用户名必须是单层安全主题值，测试密码固定为 32 位随机字母数字。"""
        if (
            not isinstance(self.username, str)
            or not isinstance(self.password, str)
            or not re.fullmatch("[a-z0-9]{20,26}", self.username)
            or not re.fullmatch("[a-zA-Z0-9]{32}", self.password)
        ):
            raise ValueError("实验账户格式错误")

    @classmethod
    def read(cls, path: Path) -> Self:
        """以仅当前用户可读的独立账户文件作为网络检查输入。

        :param path: 测试设备上的 account.json。
        :return: 通过约束检查的本机账户。
        """
        data = json.loads(read_file(path, private=True, limit=1024))
        if not isinstance(data, dict) or set(data) != {"username", "password"}:
            raise ValueError("实验账户文件结构错误")
        return cls(data["username"], data["password"])


def generate(path: Path, account: Account | None = None) -> None:
    """新建三账户导入表，或只给指定账户生成单行轮换表，不覆盖已有文件。

    :param path: 新文件路径，权限 0600。
    :param account: 可选的待轮换测试账户。
    """
    names = (
        [account.username]
        if account
        else ["pm" + secrets.token_hex(10) for _ in range(3)]
    )
    text = io.StringIO()
    writer = csv.writer(text)
    writer.writerow(["username", "password"])
    for name in names:
        password = "".join(
            secrets.choice(string.ascii_letters + string.digits) for _ in range(32)
        )
        writer.writerow([name, password])
    write_file(path, text.getvalue().encode("ascii"))


def accounts(path: Path) -> dict[str, str]:
    """读入受控运营端本次导入的独立账户，拒绝复用用户名或密码。

    :param path: 仅含 username 和 password 两列的私有 CSV。
    """
    text = read_file(path, private=True, limit=160000).decode("utf-8-sig")
    rows = csv.reader(io.StringIO(text), strict=True)
    if next(rows, None) != ["username", "password"]:
        raise ValueError("账户列不匹配")
    records: dict[str, str] = {}
    for name, password in rows:
        Account(name, password)
        if name in records:
            raise ValueError("账户格式错误或重复")
        records[name] = password
    if not 1 <= len(records) <= 2000 or len(set(records.values())) != len(records):
        raise ValueError("批次大小无效或口令重复")
    return records
