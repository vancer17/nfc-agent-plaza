"""R1 网络准入单元测试。使用不存在的设备路径，任何测试都不得拨号。

真实配对、传输、回收和故障恢复由 test_network.sh 的双节点验收独立验证。
"""

import asyncio
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from plaza_mqtt import Grant, Relation
from plaza_rtc import DirectError

from store_link import Network


class NetworkAdmission(unittest.IsolatedAsyncioTestCase):
    """显式拒绝非可信路由和失效身份，只有本关系的人工请求可唤醒拨号。"""

    def setUp(self) -> None:
        """空目录与占位引用足以测试网络建立之前的本机拒绝路径。"""
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.relation = Relation("", "", "a" * 32, "", "", Grant("door", 0), "", 0)
        self.network = Network(
            self.root, self.root, self.root, "localhost", self.root, None
        )

    def test_untrusted_route(self) -> None:
        """只使用临时部署地址，验证节点拒绝与其不符的信令主机。"""
        deployment = self.root / "broker-host.txt"
        deployment.write_text("example.ala.cn-hangzhou.emqxsl.cn\n", encoding="ascii")
        with (
            patch("plaza_mqtt.transport._DEPLOYMENT", deployment),
            self.assertRaisesRegex(DirectError, "authorization"),
        ):
            Network(
                self.root, self.root, self.root, "unexpected.invalid", self.root, None
            )

    async def test_missing_identity_does_not_retry(self) -> None:
        """本地身份无法加载时不得通过退避重试绕开。"""
        with patch("store_link.network.synchronized", return_value=True):
            async with asyncio.timeout(0.5):
                with self.assertRaisesRegex(DirectError, "authorization"):
                    await self.network.reconnect(self.relation)

    async def test_manual_wakeup_and_cancel(self) -> None:
        """校时异常期间不拨号，待机可取消，重试只唤醒相应关系并重新验证身份。"""
        with patch("store_link.network.synchronized", return_value=False) as clock:
            with self.assertRaisesRegex(DirectError, "clock"):
                await self.network.connect(self.relation)
            pending = asyncio.create_task(self.network.reconnect(self.relation))
            await asyncio.sleep(0)
            self.network.retry(self.relation.tag)
            await asyncio.sleep(0.025)
            self.assertFalse(pending.done())
            pending.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await pending
            pending = asyncio.create_task(self.network.reconnect(self.relation))
            await asyncio.sleep(0)
            clock.return_value = True
            self.network.retry("b" * 32)
            await asyncio.sleep(0.025)
            self.assertFalse(pending.done())
            self.network.retry(self.relation.tag)
            async with asyncio.timeout(0.5):
                with self.assertRaisesRegex(DirectError, "authorization"):
                    await pending
