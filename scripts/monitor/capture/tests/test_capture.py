"""仅使用合成设备。确保采流、换址和重试无需真实摄像头或授权。"""

import io
import json
import os
import tempfile
import threading
import time
import unittest
from fractions import Fraction
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import MagicMock, patch

import av

from scripts.monitor.capture import gateway, network, service
from scripts.monitor.capture.inventory import InventoryError, refreshed_source
from scripts.monitor.capture.sources import parse_source

_MAC = "02:00:00:00:00:01"
_ALIAS = "a" * 64
_PORT = 28554
_IP = "192.168.10.80"
_DEVICE = f"xiaomi://123:cn@{_IP}?did=1234&model=chuangmi.camera.81ac1"
_ITEM = {"url": _DEVICE, "info": f"ip: {_IP}, mac: {_MAC}"}
_NEW = {
    "kind": "xiaomi",
    "url": _DEVICE + "&audio=0&subtype=hd&channel=2",
    "token": "V1:example",
    "owner_confirmed": True,
}
_OLD = dict(_NEW, url=_NEW["url"].replace(_IP, "192.168.1.2"))
_ROUTE = service.Route(_PORT, _ALIAS, _MAC)


class DeviceTests(unittest.TestCase):
    @patch.object(service, "fetch_inventory")
    def test_recheck_on_lost_media_then_throttle_failures(self, fetch):
        pool = service.Inventory(Path("test"))
        fetch.side_effect = [
            {"sources": [_ITEM]},
            InventoryError("inventory_unavailable"),
        ]
        self.assertEqual(pool.candidate(_OLD, _ROUTE), _NEW)
        connected_at = time.monotonic()
        for _ in range(2):
            with self.assertRaisesRegex(InventoryError, "inventory_unavailable"):
                pool.candidate(_OLD, _ROUTE, connected_at=connected_at)
        self.assertEqual(fetch.call_count, 2)

    def test_bind_only_same_unambiguous_device(self):
        actual, mac = refreshed_source({"sources": [_ITEM]}, _OLD)
        self.assertEqual((actual, mac), (_NEW, _MAC))
        for entries in (
            [],
            [_ITEM, _ITEM],
            [dict(_ITEM, shared=True)],
            [dict(_ITEM, url=_DEVICE.replace(":cn@", ":de@"))],
            [dict(_ITEM, url=_DEVICE.replace(".81ac1", ".other"))],
            [dict(_ITEM, info=f"ip: 192.168.1.2, mac: {_MAC}")],
            [_ITEM, dict(_ITEM, url=_DEVICE.replace("did=1234", "did=5678"))],
        ):
            with self.subTest(entries=entries), self.assertRaises(InventoryError):
                refreshed_source({"sources": entries}, _OLD)

    def test_reject_invalid_material_before_query(self):
        for invalid in (
            dict(_OLD, token="invalid"),
            dict(_OLD, owner_confirmed=False),
            dict(_OLD, url=_DEVICE + "&audio=1"),
            dict(_OLD, url=_DEVICE.replace(_IP, "127.0.0.1")),
            dict(_OLD, url=_DEVICE + "&did=2"),
        ):
            with self.assertRaises((PermissionError, ValueError)):
                parse_source(invalid)

    @patch.object(service, "fetch_inventory", return_value={"sources": [_ITEM]})
    def test_deduplicate_account_queries_and_verify_mac(self, fetch):
        pool = service.Inventory(Path("test"))
        self.assertEqual(pool.candidate(_OLD, _ROUTE), _NEW)
        with self.assertRaisesRegex(InventoryError, "mac_conflict"):
            pool.candidate(_OLD, service.Route(_PORT, _ALIAS, "02:00:00:00:00:02"))
        fetch.assert_called_once()
        pool.candidate(dict(_OLD, token="V1:new"), _ROUTE)
        self.assertEqual(fetch.call_count, 2)

    @patch.object(network.subprocess, "run")
    @patch.object(network, "_ip")
    def test_direct_neighbor_required(self, query, ping):
        route = {"prefsrc": "192.168.10.1", "dev": "eth0"}
        link = {
            "ifname": "eth0",
            "addr_info": [{"local": route["prefsrc"], "prefixlen": 24}],
        }
        neighbor = {"dst": _IP, "lladdr": _MAC, "state": ["REACHABLE"]}
        query.side_effect = [[dict(route, gateway="192.168.10.254")], [link]]
        with self.assertRaisesRegex(ValueError, "routed_network"):
            network.verify_network(_IP, _MAC)
        ping.assert_not_called()
        ping.return_value.returncode = 1
        for invalid in (
            dict(neighbor, lladdr="02:00:00:00:00:02"),
            dict(neighbor, state=["STALE"]),
        ):
            query.side_effect = [[route], [link], [invalid]]
            with self.assertRaisesRegex(ValueError, "neighbor_unconfirmed"):
                network.verify_network(_IP, _MAC)
        query.side_effect = [[route], [link], [neighbor]]
        network.verify_network(_IP, _MAC)

    @patch.object(gateway, "check_gateway")
    @patch.object(gateway.subprocess, "Popen")
    def test_credential_delivery_and_loopback(self, popen, _check):
        child = MagicMock(stdout=io.BytesIO(b"INF [rtsp] listen\n"))
        child.poll.return_value = None

        def spawn(argv, **kwargs):
            for value in (_NEW["token"], _DEVICE, _ALIAS):
                self.assertNotIn(value, repr((argv, kwargs)))
            (fd,) = kwargs["pass_fds"]
            config = json.loads(os.pread(fd, 65536, 0))
            self.assertEqual(config["xiaomi"], {"123": _NEW["token"]})
            self.assertEqual(config["streams"], {_ALIAS: _NEW["url"]})
            self.assertEqual(config["app"]["modules"], ["rtsp", "xiaomi"])
            self.assertEqual(config["rtsp"]["listen"], f"127.0.0.1:{_PORT}")
            self.assertEqual(config["api"]["listen"], "")
            self.assertEqual(config["webrtc"]["listen"], "")
            return child

        popen.side_effect = spawn
        with gateway.gateway(Path("test"), parse_source(_NEW), _PORT, _ALIAS) as url:
            self.assertEqual(url, f"rtsp://127.0.0.1:{_PORT}/{_ALIAS}")
        child.terminate.assert_called_once()
        child.wait.assert_called_once()


class PacketProgressTests(unittest.TestCase):
    @staticmethod
    def packet(pts=None, dts=None, *, corrupt=False):
        packet = av.Packet(b"synthetic")
        packet.pts, packet.dts, packet.is_corrupt = pts, dts, corrupt
        return packet

    def test_dts_fallback_reordering_and_wraparound(self):
        progress = service.PacketProgress(0)
        progress.observe(self.packet((1 << 32) - 10), 0)
        progress.observe(self.packet(0), 10)
        progress.observe(self.packet((1 << 32) - 1), 12)
        progress.observe(self.packet(100, corrupt=True), 17)
        progress.observe(self.packet(), 20)
        self.assertEqual((progress.latest, progress.advanced_at), (0, 10))
        progress.observe(self.packet(dts=10), 24)
        progress.observe(self.packet(dts=20), 38)
        self.assertEqual((progress.latest, progress.advanced_at), (20, 38))

    def test_frozen_missing_or_corrupt_packets_trigger_reconnect(self):
        for sequence in (
            [self.packet(5), self.packet(4), self.packet(5)],
            [self.packet(), self.packet(), self.packet()],
            [self.packet(pts, corrupt=True) for pts in (6, 7, 8)],
        ):
            with self.subTest(sequence=sequence):
                progress = service.PacketProgress(0)
                progress.observe(self.packet(5), 0)
                progress.observe(sequence[0], 8)
                progress.observe(sequence[1], 15)
                with self.assertRaisesRegex(InventoryError, "media_stalled"):
                    progress.observe(sequence[2], 16)


class ChannelTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.path = self.root / "door.source.json"
        self.write(self.path, _OLD)

    @staticmethod
    def write(path, contents):
        path.write_text(json.dumps(contents))
        path.chmod(0o600)

    def test_routes_are_private_and_distinct(self):
        path = self.root / "routes.json"
        record = {"mac": _MAC, "port": _PORT, "path": _ALIAS}
        self.write(path, {"door": record})
        self.assertEqual(service.routes(self.root), {"door": _ROUTE})
        path.chmod(0o644)
        with self.assertRaises(PermissionError):
            service.routes(self.root)
        self.write(path, {"door": record, "area": record})
        with self.assertRaises(ValueError):
            service.routes(self.root)
        path.unlink()
        path.symlink_to(self.path)
        with self.assertRaises(OSError):
            service.routes(self.root)

    def test_atomic_change_and_concurrent_revocation(self):
        old_inode = self.path.stat().st_ino
        service.commit(self.path, _OLD, _NEW)
        self.assertEqual(service.read_private(self.path), _NEW)
        self.assertNotEqual(self.path.stat().st_ino, old_inode)
        revoked = dict(_NEW, owner_confirmed=False)
        self.write(self.path, revoked)
        with self.assertRaisesRegex(InventoryError, "binding_changed"):
            service.commit(self.path, _NEW, _OLD)
        self.assertEqual(service.read_private(self.path), revoked)

    @staticmethod
    def frames(count):
        return [
            SimpleNamespace(
                key_frame=i == 0, is_corrupt=False, pts=i, time_base=Fraction(1, 20)
            )
            for i in range(count)
        ]

    def test_warmup_requires_decodable_progression(self):
        stream = MagicMock()
        for frames in (self.frames(4), self.frames(8)[1:], self.frames(1) * 10):
            stream.decode.return_value = iter(frames)
            with self.assertRaisesRegex(InventoryError, "warmup_failed"):
                service.warmup(stream, MagicMock())
        stream.decode.return_value = iter(self.frames(5))
        service.warmup(stream, MagicMock())

    @patch.object(service, "gateway")
    @patch.object(service.av, "open")
    @patch.object(service, "verify_network")
    @patch.object(service, "warmup")
    def test_stalled_channel_closes_gateway_before_retry(
        self, _warmup, _verify, open_rtsp, start
    ):
        pool = MagicMock()
        pool.candidate.return_value = _NEW
        stream = open_rtsp.return_value.__enter__.return_value
        stream.demux.return_value = [PacketProgressTests.packet(5) for _ in range(3)]
        stopped = threading.Event()
        with (
            patch.object(service, "time") as clock,
            patch.object(stopped, "wait", side_effect=lambda _: stopped.set()),
            self.assertLogs("plaza.capture", "WARNING") as messages,
        ):
            clock.monotonic.side_effect = [100, 101, 109, 117]
            service.serve_channel("door", self.root, _ROUTE, pool, stopped)
        self.assertIn("media_stalled", messages.output[0])
        start.return_value.__exit__.assert_called_once()

    @patch.object(service, "gateway")
    @patch.object(service.av, "open")
    @patch.object(service, "verify_network")
    def test_persist_only_after_warmup_and_second_identity_check(
        self, verify, open_rtsp, start
    ):
        pool = MagicMock()
        pool.candidate.return_value = _NEW
        stream = open_rtsp.return_value.__enter__.return_value
        stream.demux.return_value = []
        for failures, frames, expected in (
            ([None], 4, _OLD),
            ([None, ValueError(_NEW["url"])], 5, _OLD),
            ([None, None], 5, _NEW),
        ):
            verify.side_effect = failures
            stream.decode.return_value = iter(self.frames(frames))
            stopped = threading.Event()
            with (
                patch.object(
                    stopped, "wait", side_effect=lambda _, event=stopped: event.set()
                ),
                self.assertLogs("plaza.capture") as messages,
            ):
                service.serve_channel("door", self.root, _ROUTE, pool, stopped)
            self.assertEqual(service.read_private(self.path), expected)
            self.assertNotIn(_DEVICE, str(messages.output))
        self.assertEqual(start.call_count, 3)
