"""用真实离线签发身份测试服务治理、时钟边界、授权重放与停用路径，不依赖云端。"""

import asyncio
import io
import os
import shutil
import socket
import tempfile
import time
import unittest
from contextlib import redirect_stdout
from dataclasses import replace
from pathlib import Path
from typing import Any
from unittest.mock import AsyncMock, patch
from uuid import uuid4

from plaza_mqtt import Route
from test_network_lab import prepare

from store_link import Service, Settings, digest, issue, notice, publish
from store_link.config import Refused, Trust
from store_link.control import Channel
from store_link.ledger import Decision, Event, Ledger
from store_link.traffic import validate


class PolicyTests(unittest.IsolatedAsyncioTestCase):
    """每个测试使用独立发证根、生产仓储和合成账号。"""

    def setUp(self) -> None:
        """生成与本机实际授权彻底隔离的同主体证明。"""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        root = self.root = Path(folder.name)
        with redirect_stdout(io.StringIO()):
            prepare(root)
        self.cfg = Settings(
            root / "data",
            root / "A",
            root / "issuer/issuer.pub",
            root / "status.bin",
            root / "approved",
            Route(Path("/etc/ssl/certs/ca-certificates.crt"), local=True),
            "owner",
            root / "test.sock",
            os.getuid(),
        )
        self.cfg.secure()
        self.a = self.cfg.pairing()
        self.b = replace(self.cfg, root=root / "B", device=root / "B").pairing()
        self.keys = [
            digest(item.peer.certificate) + "/" + digest(self.cfg.owner)
            for item in (self.a, self.b)
        ]
        issue(
            root / "issuer/issuer.key", self.keys[0], self.keys[1], self.cfg.membership
        )
        self.instance = Service(self.cfg)
        self.addCleanup(self.instance.ledger.engine.dispose)
        self.addAsyncCleanup(self.instance.close)

    async def call(self, op: str, **values: Any) -> dict[str, object]:
        """模拟已由受信工作台核实的管理员命令。

        :param op: 操作。
        :param values: 已去除密码的参数。
        """
        msg = {"actor": "admin", "owner": self.cfg.owner, "op": op}
        if op not in {"status", "summary", "list", "readiness"}:
            msg["key"] = str(uuid4())
        if op == "enable":
            msg.update(version=notice()[0], digest=notice()[1])
            values.setdefault("revision", self.instance.ledger.status().revision)
        return await self.instance.call({**msg, **values})

    def pair(self) -> str:
        """离线复用真正的邀请、核对、收据、挑战及提交。"""
        invitation, token = self.a.invite("opaque-source")
        applicant, packet = self.b.join(token)
        left, preview = invitation.inspect(packet)
        right = applicant.inspect(preview)
        row, receipt = invitation.approve(left, right.code)
        applicant.receipt(receipt)
        accepted = applicant.approve(left.code)
        confirm = self.b.pending(accepted.tag)
        db = self.instance.ledger
        db.prepare(
            row, digest(self.b.peer.certificate), "branch", "fingerprint", "同名店"
        )
        confirm.accept(invitation.commit(confirm.packet))
        db.finish(row.reference, active=True)
        return row.reference

    async def test_no_network_before_consent_or_after_restart(self) -> None:
        """无凭据也能关闭，未同意和停用后绝不发起 DNS 或 IP 连接。"""
        with (
            patch.object(socket, "getaddrinfo", side_effect=AssertionError) as dns,
            patch.object(socket.socket, "connect", side_effect=AssertionError) as dial,
        ):
            await self.instance.tick()
            with self.assertRaisesRegex(Refused, "disabled"):
                await self.call("readiness", shopId="shop_a")
            for op in ("list", "invite", "summary"):
                inputs: dict[str, dict[str, object]] = {
                    "invite": {"source": "x", "shopId": "shop_a"},
                    "summary": {"id": "a" * 16, "epoch": 1},
                }
                args = inputs.get(op, {})
                with self.assertRaisesRegex(Refused, "disabled"):
                    await self.call(op, **args)
            with self.assertRaisesRegex(Refused, "stale"):
                await self.call("enable", digest="different")
            self.assertFalse((await self.call("status"))["enabled"])
            await self.call("enable")
            self.pair()
            self.cfg.status.unlink()
            await self.call("disable")
            restarted = Service(self.cfg)
            await restarted.tick()
            self.assertFalse(restarted.ledger.status().enabled)
            self.assertIsNone(restarted.runner)
            await restarted.close()
            restarted.ledger.engine.dispose()
            dns.assert_not_called()
            dial.assert_not_called()

    async def test_upgrade_disables_without_destroying_existing_pair(self) -> None:
        """旧版启用记录在升级启动时失效，不能替管理员签署或自动恢复。"""
        old = ("1", digest("原服务管理告知"))
        with (
            patch("store_link.ledger.notice", return_value=old),
            patch("store_link.service.notice", return_value=old),
        ):
            await self.call("enable", version=old[0], digest=old[1])
            ref = self.pair()
        await self.instance.close()
        self.instance.ledger.engine.dispose()
        with patch.object(socket.socket, "connect", side_effect=AssertionError):
            restarted = Service(self.cfg)
            self.addCleanup(restarted.ledger.engine.dispose)
            self.addAsyncCleanup(restarted.close)
            await restarted.tick()
            status = restarted.ledger.status()
            self.assertFalse(status.enabled)
            self.assertEqual(status.accepted, old[0])
            self.assertEqual(status.disabled_by, "policy")
            self.assertEqual(restarted.ledger.read(ref).status(), "paused")
            self.assertIsNone(restarted.trust)
            self.assertIsNone(restarted.runner)

    async def test_notice_changes_during_activation(self) -> None:
        """管理员核对后若安装包正好替换了告知，提交必须回滚且不能产生同意记录。"""
        key = str(uuid4())
        with (
            patch("store_link.ledger.notice", return_value=("updated", "changed")),
            self.assertRaisesRegex(Refused, "stale"),
        ):
            await self.call("enable", key=key)
        self.assertFalse(self.instance.ledger.status().enabled)
        self.assertIsNone(self.instance.trust)
        with self.instance.ledger.sessions() as db:
            self.assertIsNone(db.get_one(Event, digest(key)).policy)
            self.assertEqual(db.get_one(Decision, digest(key)).outcome, "rejected")

    async def test_status_requires_readable_policy(self) -> None:
        """无法读取完整告知时，状态查询立即停发。恢复文件后仍需重新同意。"""
        await self.call("enable")
        ref = self.pair()
        with patch("store_link.ledger.notice", side_effect=Refused("unconfigured")):
            self.assertFalse((await self.call("status"))["enabled"])
        self.assertIsNone(self.instance.trust)
        self.assertEqual(self.instance.ledger.read(ref).status(), "paused")
        self.assertFalse((await self.call("status"))["enabled"])

    async def test_consent_cannot_inherit_previous_worker(self) -> None:
        """查询先触发告知失效，定时任务尚未运行时快速重启仍应清理先前工作。"""
        await self.call("enable")
        worker = asyncio.create_task(asyncio.sleep(3600))
        self.instance.pair_job = worker
        with (
            patch("store_link.ledger.notice", return_value=("updated", "changed")),
            self.assertRaisesRegex(Refused, "disabled"),
        ):
            await self.call("list")
        self.assertTrue((await self.call("enable"))["enabled"])
        self.assertTrue(worker.cancelled())
        self.assertIsNone(self.instance.pair_job)

    async def test_normal_restart_rechecks_approved_grant(self) -> None:
        """正常进程退出保留启用意图，重新启动须检查身份才能恢复原连接。"""
        await self.call("enable")
        ref = self.pair()
        await self.instance.close()
        self.instance.ledger.engine.dispose()
        restarted = Service(self.cfg)
        self.addCleanup(restarted.ledger.engine.dispose)
        self.addAsyncCleanup(restarted.close)
        with patch.object(Channel, "run", new_callable=AsyncMock) as run:
            await restarted.tick()
            await asyncio.sleep(0)
            run.assert_awaited_once()
        self.assertIsNotNone(restarted.trust)
        self.assertEqual(restarted.ledger.read(ref).status(), "active")

    async def test_disable_fences_pending_readiness(self) -> None:
        """门店预检等待期间停用又重新同意，旧页面结果仍须丢弃。"""
        await self.call("enable")
        started, release = asyncio.Event(), asyncio.Event()

        async def sources() -> dict[str, dict[str, str]]:
            """等待完成停启后才返回本地门店的可用入口。"""
            started.set()
            await release.wait()
            return {"door": {"shopId": "shop_a", "label": "南门"}}

        with patch.object(self.instance.traffic, "sources", side_effect=sources):
            pending = asyncio.create_task(self.call("readiness", shopId="shop_a"))
            await asyncio.wait_for(started.wait(), 1)
            await self.call("disable")
            await self.call("enable")
            release.set()
            with self.assertRaisesRegex(Refused, "stale"):
                await pending

    async def test_cancel_interrupted_pair_retires_credential(self) -> None:
        """最终证明已落地而授权仍在准备阶段时，取消必须同时阻断凭据恢复。"""
        await self.call("enable")
        with patch.object(self.instance.ledger, "finish"):
            ref = self.pair()
        self.assertTrue(self.a.confirmed(ref))
        self.assertEqual((await self.call("cancel", id=ref)), {"ok": True})
        self.assertFalse(self.instance.ledger.rows("preparing"))
        with self.assertRaises(ValueError):
            self.a.confirmed(ref)
        await self.instance.tick()
        self.assertIsNone(self.instance.runner)

    async def test_disable_before_first_signal_task_tick(self) -> None:
        """邀请入队后、订阅确认前立刻停用时，结束工作台等待且绝不拨号。"""
        await self.call("enable")
        with (
            patch.object(
                self.instance.traffic,
                "sources",
                return_value={"door": {"shopId": "shop_a", "label": "门店南门"}},
            ),
            patch("store_link.exchange.signaling", side_effect=AssertionError) as dial,
        ):
            ready = await self.instance._begin({"shopId": "shop_a", "source": "door"})
            await self.call("disable")
            with self.assertRaisesRegex(Refused, "disabled"):
                await asyncio.wait_for(ready, 1)
            dial.assert_not_called()
            self.assertIsNone(self.instance.pair_job)
            self.assertIsNone(self.instance.exchange)

    async def test_source_invalidation_survives_service_switch(self) -> None:
        """来源已变更时不能先暂停再恢复，也不能借停启把失效授权转回可恢复。"""
        await self.call("enable")
        ref = self.pair()
        self.instance.ledger.change(ref, 1, "invalidate")
        with self.assertRaisesRegex(Refused, "denied"):
            await self.call("pause", id=ref, epoch=2)
        await self.call("disable")
        await self.call("enable")
        self.assertEqual(self.instance.ledger.read(ref).status(), "suspended")
        with (
            patch.object(
                self.instance.traffic,
                "sources",
                return_value={"fingerprint": {"shopId": "shop_a", "label": "门店南门"}},
            ),
            self.assertRaisesRegex(Refused, "denied"),
        ):
            await self.call("resume", id=ref, epoch=2)

    async def test_ambiguous_sources_not_eligible(self) -> None:
        """重复指纹、未知字段和缺失归属都不能用于门店预检或邀请。"""
        await self.call("enable")
        traffic = self.instance.traffic
        traffic.cfg = replace(
            self.cfg, traffic=self.root / "only-local.sock", traffic_uid=os.getuid()
        )
        entry = {"id": "door", "shopId": "shop_a", "label": "门店 · 南门"}
        for rows in (
            [entry, dict(entry, shopId="shop_b")],
            [dict(entry, channel="private")],
            [{"id": "door", "label": "南门"}],
            [dict(entry, shopId="")],
        ):
            with (
                patch.object(traffic, "_call", return_value={"sources": rows}),
                self.assertRaisesRegex(Refused, "unavailable"),
            ):
                await self.call("readiness", shopId="shop_a")
        self.assertTrue(self.instance.ledger.status().enabled)

    async def test_confirmation_version_and_idempotency(self) -> None:
        """版本变动后自动停用，旧请求编号和旧开关版本不得复活。"""
        key = str(uuid4())
        await self.call("enable", key=key)
        ref = self.pair()
        with patch("store_link.ledger.notice", return_value=("2", "changed")):
            await self.instance.tick()
            self.assertFalse(self.instance.ledger.status().enabled)
        with self.assertRaisesRegex(Refused, "conflict"):
            await self.call("enable", key=key)
        with self.assertRaisesRegex(Refused, "stale"):
            await self.call("enable", revision=0)
        await self.call("enable")
        self.assertEqual(self.instance.ledger.read(ref).status(), "paused")
        with self.assertRaisesRegex(Refused, "stale"):
            await self.call("resume", id=ref, epoch=1)

    async def test_decision_follows_grant_transaction(self) -> None:
        """已提交的停用和暂停状态不能被断开清理失败或重放覆盖。"""
        await self.call("enable")
        ref = self.pair()
        pause, stale, stop = [str(uuid4()) for _ in range(3)]
        await self.call("pause", id=ref, epoch=1, key=pause)
        with self.assertRaisesRegex(Refused, "stale"):
            await self.call("resume", id=ref, epoch=1, key=stale)
        with (
            patch.object(self.instance, "_stop", side_effect=OSError),
            self.assertRaises(OSError),
        ):
            await self.call("disable", key=stop)
        self.assertFalse(self.instance.ledger.status().enabled)
        with self.instance.ledger.sessions() as db:
            self.assertEqual(db.get_one(Decision, digest(pause)).expected, 1)
            self.assertEqual(db.get_one(Decision, digest(pause)).outcome, "committed")
            self.assertEqual(db.get_one(Decision, digest(stale)).outcome, "rejected")
            self.assertEqual(db.get_one(Decision, digest(stop)).outcome, "committed")

    async def test_tenant_and_foreign_request(self) -> None:
        """同一签发根下未获明确同主体批准的节点不得发起申请。"""
        with self.assertRaisesRegex(Refused, "forbidden"):
            await self.call("status", owner="another")
        with self.assertRaisesRegex(Refused, "invalid"):
            await self.call("status", scope="all")
        with self.assertRaisesRegex(Refused, "denied"):
            Trust(replace(self.cfg, owner="another"), self.a)
        foreign = replace(self.b.peer, certificate="foreign")
        with self.assertRaisesRegex(Refused, "denied"):
            Trust(self.cfg, self.a).check(foreign)
        self.cfg.membership.write_bytes(b"x" * 120)
        with self.assertRaisesRegex(Refused, "denied"):
            await self.call("enable")

    async def test_daily_status_expiry_and_reload(self) -> None:
        """连续运行跨越清单到期时刻，提前预警，过期阻断并在签名更新后自行恢复。"""
        await self.call("enable")
        assert self.instance.trust is not None
        end = self.instance.trust.deadline
        for offset in (-7 * 3600000, -5 * 3600000, 2000):
            instant = end + offset
            with (
                patch("time.time", return_value=instant / 1000),
                patch("time.time_ns", return_value=instant * 1000000),
            ):
                await self.instance.tick()
                state = await self.call("status")
                if offset < 0:
                    self.assertEqual(
                        state["problem"],
                        None if offset < -6 * 3600000 else "renewal_due",
                    )
                    await self.call("list")
                    continue
                self.assertIsNone(self.instance.trust)
                with self.assertRaisesRegex(Refused, "unavailable"):
                    await self.call("list")
                with redirect_stdout(io.StringIO()):
                    publish(self.root / "issuer", self.cfg.status)
                await self.instance.tick()
                self.assertIsNone((await self.call("status"))["problem"])
                await self.call("list")

    async def test_seven_days_and_status_renewal(self) -> None:
        """签名清单跨天更新后旧配对仍有效，过期授权必须由 A 重新批准。"""
        await self.call("enable")
        ref = self.pair()
        db = self.instance.ledger
        old = db.read(ref)
        original = self.cfg.status.read_bytes()
        later = time.time() + 8 * 86400
        with (
            patch("time.time", return_value=later),
            patch("time.time_ns", return_value=int(later * 1e9)),
        ):
            with self.assertRaises(ValueError):
                self.a.refresh()
            with redirect_stdout(io.StringIO()):
                publish(self.root / "issuer", self.cfg.status)
            self.a.refresh()
            self.assertEqual(self.a.confirmed(ref).reference, ref)
            self.assertEqual(db.read(ref).status(), "expired")
            db.change(ref, old.epoch, "renew")
            row = db.read(ref)
            self.assertGreater(row.since, old.until)
            self.assertEqual(row.status(), "active")
            self.cfg.status.write_bytes(original)
            with self.assertRaises(ValueError):
                self.a.refresh()

    async def test_revoked_peer_can_be_removed_offline(self) -> None:
        """对端已失效时本机仍可解除关系，且不能重试建连或恢复授权。"""
        await self.call("enable")
        ref = self.pair()
        self.a.revoke(self.a.confirmed(ref).tag)
        await self.instance.tick()
        self.assertIsNone(self.instance.runner)
        rows = (await self.call("list"))["relations"]
        assert isinstance(rows, list)
        self.assertEqual(rows[0]["state"], "suspended")
        self.assertFalse(rows[0]["connected"])
        self.assertEqual(rows[0]["problem"], "peer_invalid")
        for op in ("retry", "renew", "resume"):
            with self.assertRaisesRegex(Refused, "peer_invalid"):
                await self.call(op, id=ref, epoch=1)
        await self.call("remove", id=ref, epoch=1)
        self.assertEqual((await self.call("list"))["relations"], [])

    async def test_revoke_block_old_backup(self) -> None:
        """仅替换旧业务库时，外部最低版本使启动失败。"""
        await self.call("enable")
        ref = self.pair()
        files = self.cfg.root / "service.sqlite"
        shutil.copy(files, self.root / "old")
        await self.call("remove", id=ref, epoch=1)
        with self.assertRaises(Refused):
            self.instance.ledger.read(ref)
        with self.assertRaises(ValueError):
            self.a.confirmed(ref)
        self.instance.ledger.engine.dispose()
        shutil.copy(self.root / "old", files)
        with self.assertRaisesRegex(Refused, "stale"):
            Ledger(self.cfg.root, self.cfg.owner)

    async def test_pause_during_read(self) -> None:
        """来源在读取后暂停，交付前不得沿用旧授权。"""
        await self.call("enable")
        ref = self.pair()
        node = self.instance
        assert node.trust
        channel = Channel(node.trust, node.ledger, node.traffic, self.a.confirmed(ref))
        before = channel.current()
        entered, release = asyncio.Event(), asyncio.Event()

        async def blocked(source: str, since: int) -> dict[str, object]:
            """模拟挂起的本地只读调用，精确控制撤权与回包的先后。

            :param source: 原授权对应的来源。
            :param since: 首次签发时间。
            """
            entered.set()
            await release.wait()
            return {"entries": 3, "state": "complete", "end": int(time.time() * 1000)}

        link = AsyncMock()
        packet = {
            "op": "traffic.summary.read",
            "request": "1" * 32,
            "epoch": 1,
            "resource": before.resource,
            "until": int(time.time() * 1000) + 3000,
        }
        link.receive.side_effect = [packet, ConnectionError()]
        with patch.object(node.traffic, "read", side_effect=blocked):
            request = asyncio.create_task(channel._serve(link))
            await asyncio.wait_for(entered.wait(), 1)
            await self.call("pause", id=ref, epoch=before.epoch)
            release.set()
            with self.assertRaises(ConnectionError):
                await request
        link.send.assert_awaited_once()
        reply = link.send.await_args.args[0]
        self.assertNotIn("summary", reply)
        self.assertEqual(reply["error"], "stale")
        self.assertNotEqual(before.epoch, channel.current().epoch)
        self.assertEqual(channel.current().status(), "paused")
        await self.call("disable")
        with self.assertRaisesRegex(Refused, "disabled"):
            channel.current()

    def test_summary_projection(self) -> None:
        """拒绝额外字段、伪造完整观测、整窗缺测显示为零和过期结果。"""
        end = int(time.time()) // 300 * 300000
        sample = {
            "start": end - 300000,
            "end": end,
            "asOf": end,
            "entries": 0,
            "state": "complete",
            "plannedMs": 300000,
            "validMs": 300000,
            "revision": 1,
        }
        self.assertEqual(validate(sample)["entries"], 0)
        for invalid in (
            {"sql": "query"},
            {"validMs": 299800},
            {"state": "missing"},
            {"asOf": end - 1},
            {"entries": False},
            {"revision": 2**64},
        ):
            with self.assertRaises(Refused):
                validate({**sample, **invalid})
