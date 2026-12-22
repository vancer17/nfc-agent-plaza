"""标定授权通知测试。复用实际 SQLite 文件、WAL 与内核目录事件，区分业务提交和无副作用的查阅。"""

import asyncio
import sqlite3
import unittest
from contextlib import closing
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

if find_spec("cv2") is None:
    raise unittest.SkipTest("标定订阅使用客流 CPU 环境")

from traffic.calibration_access import Authority
from traffic.calibration_events import watch_access


class AccessEvents(unittest.IsolatedAsyncioTestCase):
    """验证不以周期开库维持授权，也不因读端创建空 WAL 自行触发下一轮复核。"""

    async def test_wal_reader_and_commit(self) -> None:
        """读取并关闭只读业务连接时保持静默，真正写入授权库或业务库时立即唤醒。

        :returns: 合成账号及门店事务的通知符合预期。
        """
        root = Path(self.enterContext(TemporaryDirectory()))
        authority = Authority(root / "accounts.sqlite", root / "shops.sqlite", "https://example.test", root / "monitor")
        for db in (authority.accounts, authority.shops):
            with closing(sqlite3.connect(db)) as setup:
                setup.execute("PRAGMA journal_mode=WAL")
                setup.execute("CREATE TABLE grants(active INTEGER)")
        wake = asyncio.Event()
        with watch_access(authority, wake.set):
            for db in (authority.accounts, authority.shops):
                with closing(sqlite3.connect(db)) as reader:
                    reader.execute("SELECT * FROM grants").fetchall()
            with self.assertRaises(TimeoutError):
                await asyncio.wait_for(wake.wait(), .1)
            with closing(sqlite3.connect(authority.accounts)) as accounts:
                with accounts:
                    accounts.execute("INSERT INTO grants VALUES(1)")
                await asyncio.wait_for(wake.wait(), 1)
                wake.clear()
                with self.assertRaises(TimeoutError):
                    await asyncio.wait_for(wake.wait(), .1)
                with closing(sqlite3.connect(authority.shops)) as shops, shops:
                    shops.execute("INSERT INTO grants VALUES(1)")
                await asyncio.wait_for(wake.wait(), 1)
