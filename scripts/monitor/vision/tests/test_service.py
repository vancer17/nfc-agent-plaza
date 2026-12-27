"""本机采集、规则撤权、结果隔离以及真实 H.264 源时钟的集成回归。"""

import hmac
import json
import socket
import sqlite3
import tempfile
import threading
import time
import unittest
from contextlib import closing
from fractions import Fraction
from pathlib import Path
from unittest.mock import Mock, patch
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import av
from aiortc.codecs.h264 import H264Encoder
from aiortc.rtp import RtpPacket

from scripts.monitor.vision import capture
from scripts.monitor.vision.capture import CLOCK, Picture, Sampler, pictures
from scripts.monitor.vision.replay import example
from scripts.monitor.vision.service import (
    Channel,
    Runtime,
    Sample,
    SnapshotServer,
    handler,
    load,
)


class CaptureTests(unittest.TestCase):
    """实际编解码时保留任意 RTP 原点、回绕和采样抖动。"""

    def test_sample_jitter(self) -> None:
        """5 FPS 源每帧约 200ms，微小抖动不能导致再次减半。"""
        ticks = [0, 198, 401, 599, 802, 999, 1198, 1399, 1600, 1800]
        sampler = Sampler(5)
        self.assertTrue(all(sampler.take(i * 90) for i in ticks))
        self.assertFalse(sampler.take(ticks[-1] * 90))
        sampler = Sampler(3)
        self.assertEqual(
            [i for i in ticks if sampler.take(i * 90)], [0, 401, 802, 1198, 1399, 1800]
        )
        self.assertTrue(sampler.take(5 * CLOCK))
        self.assertFalse(sampler.take(5 * CLOCK + 1))

    def test_decoded_clock(self) -> None:
        """用本地生成的 H.264 包验证帧关联和两个 RTP 字段的回绕，无需网络与摄像机。"""
        enc = H264Encoder()
        seq = 65535
        packets = []
        origin = 2**32 - 1200
        for i in range(3):
            frame = av.VideoFrame(320, 180, "yuv420p")
            for plane in frame.planes:
                plane.update(bytes([48 + i * 25]) * plane.buffer_size)
            frame.pts = i
            frame.time_base = Fraction(1, 25)
            payloads, stamp = enc.encode(frame, force_keyframe=i == 0)
            for j, payload in enumerate(payloads):
                packet = RtpPacket(
                    sequence_number=seq,
                    timestamp=(origin + stamp) % 2**32,
                    ssrc=17,
                    marker=int(j == len(payloads) - 1),
                    payload=payload,
                )
                packets.append((packet, b""))
                seq = (seq + 1) % 65536
        with (
            socket.socket() as sock,
            patch.object(capture, "_rtp", return_value=packets),
        ):
            frames = list(pictures(sock, "test", ""))
            self.assertEqual(
                [f.ticks for f in frames], [origin + i * 3600 for i in range(3)]
            )
            self.assertEqual([f.frame.pts for f in frames], [f.ticks for f in frames])
            packets[-1][0].sequence_number += 2
            with self.assertRaises(ValueError):
                list(pictures(sock, "test", ""))


class ServiceTests(unittest.TestCase):
    """使用隔离的门店目录和临时回环端口，模拟机位改绑、模型延迟和访问授权。"""

    def setUp(self) -> None:
        """构建与工作台相同的机位与规则关联，不写入业务库。"""
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        (self.root / "monitor").mkdir()
        self.config = self.root / "monitor/config.json"
        key = "7" * 48
        addr = "rtsp://127.0.0.1/test"
        self.config.write_text(
            json.dumps(
                {
                    "accessKey": key,
                    "sources": [{"shopId": "s", "id": "test0", "main": addr}],
                }
            )
        )
        self.config.chmod(0o600)
        self.db = sqlite3.connect(self.root / "shops.sqlite")
        self.addCleanup(self.db.close)
        self.db.executescript("""
        CREATE TABLE shops(id,owner);
        CREATE TABLE monitor_analytics(shop,owner,payload,bindings);
        INSERT INTO shops VALUES('s','a');
        """)
        self.db.execute(
            "INSERT INTO monitor_analytics VALUES('s','a',?,?)",
            (
                json.dumps({"cameras": [example(0, True, 5)]}),
                json.dumps(
                    {"test0": hmac.digest(key.encode(), addr.encode(), "sha256").hex()}
                ),
            ),
        )
        self.db.commit()
        self.token, self.plans = load(self.root)
        self.assertEqual(len(self.plans), 1)
        runtime = self.runtime = Runtime(self.root)
        with patch("scripts.monitor.vision.service.Reader.read"):
            runtime.reload()
        self.addCleanup(runtime.apply, "", {})
        self.channel: Channel = runtime.active[1]["s", "test0"]
        self.channel.reader.online = True
        self.channel.reader.epoch = "fresh"

    def test_revoked(self) -> None:
        """同名换源、设备禁用、所有权变化都拒绝沿用上次标定。"""
        self.db.executescript("""
        INSERT INTO shops VALUES('bad','a');
        INSERT INTO monitor_analytics VALUES('bad','a','malformed','{}');
        """)
        with self.assertLogs("monitor", level="WARNING"):
            self.runtime.reload()
        self.assertIs(self.runtime.active[1]["s", "test0"], self.channel)
        self.db.execute("DELETE FROM shops WHERE id='bad'")
        self.db.execute("UPDATE shops SET owner='b'")
        self.db.commit()
        self.assertEqual(load(self.root)[1], {})
        self.db.execute("UPDATE shops SET owner='a'")
        self.db.commit()
        config = json.loads(self.config.read_bytes())
        source = config["sources"][0]
        source["enabled"] = False
        self.config.write_text(json.dumps(config))
        self.assertEqual(load(self.root)[1], {})
        source["enabled"] = True
        self.config.write_text(json.dumps(config))
        self.runtime.reload()
        self.assertIs(self.runtime.active[1]["s", "test0"], self.channel)
        self.config.write_text(
            self.config.read_text().replace("127.0.0.1", "localhost")
        )
        self.runtime.reload()
        self.assertTrue(self.channel.reader.stopped.is_set())
        self.assertEqual(self.runtime.active[1], {})

    def test_rtsp_request_uses_configured_loopback_port(self) -> None:
        """从真实规则加载到本机 RTSP 首次协商均使用同一个非默认端口，不连接相机。"""
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen(1)
            listener.settimeout(3)
            port = listener.getsockname()[1]
            runtime = Runtime(self.root, rtsp_port=port)
            try:
                runtime.reload()
                with listener.accept()[0] as reader:
                    reader.settimeout(3)
                    first = reader.makefile("rb")
                    with first:
                        self.assertEqual(
                            first.readline(),
                            f"DESCRIBE rtsp://127.0.0.1:{port}/s/test0/main RTSP/1.0\r\n".encode(),
                        )
                    runtime.apply("", {})
            finally:
                runtime.apply("", {})

    def test_catalog_without_wall(self) -> None:
        """兼容旧的独立机位编号，无需视频墙记录。换机不能挪用历史统计。"""
        config = json.loads(self.config.read_bytes())
        source = config["sources"][0]
        source["cameraId"] = "old-id"
        self.config.write_text(json.dumps(config))
        self.assertEqual(load(self.root)[1], {})
        self.db.execute(
            """UPDATE monitor_analytics
            SET payload=json_set(payload,'$.cameras[0].cameraId','old-id'),
                bindings=replace(bindings,'test0','old-id')"""
        )
        self.db.commit()
        _, plans = load(self.root)
        self.assertEqual(set(plans), {("s", "old-id")})
        self.assertEqual(plans["s", "old-id"].path, "s/test0/main")
        config["sources"].append({**source, "shopId": "other"})
        source["label"] = "改名"
        self.config.write_text(json.dumps(config))
        self.assertEqual(load(self.root)[1], plans)
        for duplicate in ({"cameraId": "new-id"}, {"id": "new-alias"}):
            config["sources"][1] = {**source, **duplicate}
            self.config.write_text(json.dumps(config))
            with self.assertRaises(ValueError):
                load(self.root)

    def test_only_latest(self) -> None:
        """模拟 150、500 和 2000ms 推理。仅最近一帧进入待处理队列，过期结果不能推进引擎。"""
        channel = self.channel
        detector = Mock()
        detector.detect.return_value = []
        channel.epoch = "fresh"
        channel.engine = Mock()
        channel.engine.observe.return_value = {"boxes": []}
        for i, delay in enumerate((0.15, 0.5, 2.0)):
            for j in range(3):
                frame = Picture(2**32 + j, 0, av.VideoFrame())
                channel.reader.pending.append(Sample(frame, "fresh", i + j / 3))
            self.assertEqual(len(channel.reader.pending), 1)
            with patch("time.monotonic", side_effect=[0, delay, delay]):
                channel.consume(detector)
                result = channel.snapshot()
            if delay < 0.75:
                self.assertEqual((result["status"], result["rtpTimestamp"]), ("ok", 2))
            else:
                self.assertEqual((result["status"], result["boxes"]), ("stale", []))
        self.assertEqual(channel.engine.observe.call_count, 2)
        self.assertEqual(channel.late, 1)

    def test_snapshot(self) -> None:
        """真实 HTTP 连接只能读取授权店的快照，换代立即清空旧框。"""
        self.channel.epoch = "fresh"
        self.channel.last = (
            time.monotonic(),
            {"streamEpoch": "fresh", "boxes": [{"trackId": 1}], "status": "ok"},
        )
        with SnapshotServer(("127.0.0.1", 0), handler(self.runtime)) as server:
            with (
                self.assertRaises(OSError),
                SnapshotServer(server.server_address, handler(self.runtime)),
            ):
                self.fail("不能重复启用同一结果端口")
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            try:

                def read(shop: str, token: str) -> list:
                    """以独立请求读取本机服务。"""
                    url = f"http://127.0.0.1:{server.server_port}/snapshot?shopId={shop}&cameraIds=test0"
                    with closing(
                        urlopen(
                            Request(url, headers={"Authorization": "Bearer " + token}),
                            timeout=2,
                        )
                    ) as resp:
                        return json.load(resp)["items"]

                with self.assertRaises(HTTPError) as denied:
                    read("s", "unauthorized")
                self.assertEqual(denied.exception.code, 403)
                self.assertEqual(read("other", self.token), [])
                self.assertTrue(read("s", self.token)[0]["boxes"])
                self.channel.reader.epoch = "restarted"
                self.assertFalse(read("s", self.token)[0]["boxes"])
            finally:
                server.shutdown()
                thread.join()
