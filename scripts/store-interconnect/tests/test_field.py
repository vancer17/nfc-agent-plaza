"""手工协商的文件边界与直连回归。实际传输仅在独立试验网卡上执行。"""

import asyncio
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from aioice.ice import get_host_addresses

from interconnect import Peer, field

_ISOLATED = set(get_host_addresses(use_ipv4=True, use_ipv6=True)) == {"192.0.2.15"}


class FieldTests(unittest.IsolatedAsyncioTestCase):
    """验证新目录、受控传递和退出回收。"""

    async def test_workspace(self) -> None:
        """拒绝共享目录、目录链接和预先放入的协商文件。"""
        with tempfile.TemporaryDirectory() as temporary:
            root = Path(temporary)
            slot = root / "slot"
            slot.mkdir(mode=0o700)
            alias = root / "link"
            alias.symlink_to(slot)
            with self.assertRaises(PermissionError):
                await field.exchange("answer", alias, None)
            slot.chmod(0o755)
            with self.assertRaises(PermissionError):
                await field.exchange("answer", slot, None)
            slot.chmod(0o700)
            (slot / "offer.sdp").touch(mode=0o600)
            with self.assertRaises(FileExistsError):
                await field.exchange("answer", slot, None)

    async def test_untrusted_input(self) -> None:
        """不解析特殊文件、非私有文件、链接或超长描述。"""
        for kind in ("fifo", "shared", "symbolic", "hard", "size"):
            with (
                self.subTest(kind=kind),
                tempfile.TemporaryDirectory() as temporary,
                patch.object(field, "Peer", autospec=True) as factory,
                patch.object(field, "report"),
            ):
                root = Path(temporary)
                task = asyncio.create_task(field.exchange("answer", root, None))
                await asyncio.sleep(0)
                source = root / "other"
                source.write_bytes(b"v=0\r\n")
                source.chmod(0o600)
                target = root / "offer.sdp"
                match kind:
                    case "fifo":
                        os.mkfifo(target, mode=0o600)
                    case "symbolic":
                        target.symlink_to(source)
                    case "hard":
                        target.hardlink_to(source)
                    case "size":
                        target.write_bytes(b"s" * 65537)
                        target.chmod(0o600)
                    case "shared":
                        source.rename(target)
                        target.chmod(0o644)
                with self.assertRaises(OSError):
                    await task
                factory.return_value.answer.assert_not_awaited()
                factory.return_value.close.assert_awaited_once()

    async def test_replaced_file(self) -> None:
        """取消时保留被替换的同名文件，避免清理其他任务的数据。"""
        with (
            tempfile.TemporaryDirectory() as temporary,
            patch.object(field, "Peer", autospec=True) as factory,
            patch.object(field, "report"),
        ):
            root = Path(temporary)
            factory.return_value.offer.return_value = "v=0\r\n"
            task = asyncio.create_task(field.exchange("offer", root, None))
            await asyncio.sleep(0)
            local = root / "offer.sdp"
            self.assertEqual(local.read_bytes(), b"v=0\r\n")
            self.assertEqual(local.stat().st_mode & 0o777, 0o600)
            local.unlink()
            local.write_bytes(b"other")
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            self.assertEqual(local.read_bytes(), b"other")
            factory.return_value.close.assert_awaited_once()

    @unittest.skipUnless(_ISOLATED, "需要独立测试网卡")
    async def test_exchange(self) -> None:
        """分别投递两份标准描述，只留下由对端提供的副本，并验证实际选中路径。"""
        with (
            tempfile.TemporaryDirectory() as temporary,
            patch.object(field, "Peer", side_effect=[Peer(lab=True), Peer(lab=True)]),
            patch.object(field, "report") as report,
        ):
            left = Path(temporary) / "left"
            right = Path(temporary) / "right"
            for slot in (left, right):
                slot.mkdir(mode=0o700)
            async with asyncio.timeout(5), asyncio.TaskGroup() as tasks:
                tasks.create_task(field.exchange("answer", right, None))
                tasks.create_task(field.exchange("offer", left, None))
                for src, dst, name in (
                    (left, right, "offer.sdp"),
                    (right, left, "answer.sdp"),
                ):
                    while not (src / name).exists():
                        await asyncio.sleep(0.01)
                    temp = dst / "incoming"
                    temp.write_bytes((src / name).read_bytes())
                    temp.chmod(0o600)
                    temp.rename(dst / name)
            self.assertEqual(list(left.iterdir()), [left / "answer.sdp"])
            self.assertEqual(list(right.iterdir()), [right / "offer.sdp"])
            self.assertEqual(
                [
                    c.kwargs["ice"]
                    for c in report.call_args_list
                    if c.args == ("field_query",)
                ],
                ["host->host"] * 2,
            )
