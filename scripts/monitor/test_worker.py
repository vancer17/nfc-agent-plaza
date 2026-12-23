"""门店试算进程的会话单元测试。仅注入合成脚点，隔离采集、模型、图像编码和后台线程。"""

import sys
import unittest
from collections.abc import Callable
from unittest.mock import Mock, patch

if __package__:
    from . import analytics
else:
    import analytics

# 只替换可选的媒体和推理依赖，保留实际统计实现。离开导入范围即还原模块表。
with patch.dict(sys.modules, {"av": Mock(), "cv2": Mock(), "detector": Mock(), "analytics": analytics}):
    if __package__:
        from . import worker
    else:
        import worker


def rule(reverse: bool = False, y: float = 0.5) -> dict:
    """构造一条水平门线，方便同一组脚点在不同规则下产生可区分的结果。"""
    return {
        "width": 1280, "height": 720, "zones": [],
        "line": {"a": {"x": 0.2, "y": y}, "b": {"x": 0.8, "y": y}, "reverse": reverse},
    }


class TestCamera(unittest.TestCase):
    """通过机位的读取接口检查已发布版本、试算会话和确认时刻的边界。"""

    def setUp(self) -> None:
        """保留机位初始化逻辑，禁止启动采集及推理线程，用固定时钟消除等待。"""
        with patch.object(worker.threading.Thread, "start"):
            self.camera = worker.Camera("", Mock())
        clock = patch.object(worker, "time")
        self.addCleanup(clock.stop)
        self.clock = clock.start()
        self.clock.time.return_value = 100.0
        self.clock.monotonic.return_value = 100.0
        self.sequence = 0
        self.release = {"version": 2, "rule": rule()}
        self.published = {"mode": "published", "version": 2, "published": self.release}
        self.feed(0.2)

    def feed(self, y: float | None) -> None:
        """在推理输出边界投递同一帧，None 表示画面有效但无行人。"""
        self.sequence += 1
        frame = {
            "width": 1280, "height": 720, "at": 99000 + self.sequence, "sequence": self.sequence,
            "session": self.camera.session,
            "tracks": [] if y is None else [{"id": 1, "x": 0.5, "y": y}],
        }
        for target in [self.camera.active, *self.camera.trials.values()]:
            if target is not None:
                target.observe(frame, self.sequence / 8)
        self.camera.frame = frame

    def read(self, data: dict, on_wait: Callable[[], None] | None = None) -> dict:
        """在请求等待新帧时同步投递一次指定事件，避免真实超时和并发调度。"""
        def wait(_timeout: float) -> None:
            """意外等待或重复等待直接报错，避免错误分支挂起测试。"""
            nonlocal on_wait
            if on_wait is None:
                self.fail("请求意外等待了新帧")
            action, on_wait = on_wait, None
            action()

        with patch.object(self.camera.condition, "wait", side_effect=wait):
            return self.camera.read(data)

    def test_live_cursor(self) -> None:
        """视频墙直接获取最新帧，重复请求等待新帧，断点重连不受上一会话序号限制。"""
        live = {"mode": "live", "published": None}
        first = self.read(live)
        self.assertEqual(first["tracks"][0]["id"], 1)
        after = {**live, "after": {"session": first["session"], "sequence": first["sequence"]}}
        next_frame = self.read(after, lambda: self.feed(None))
        self.assertEqual(next_frame["tracks"], [])
        self.assertEqual(next_frame["sequence"], first["sequence"] + 1)
        self.assertEqual(self.read(after), next_frame)
        self.camera.session = "restart"
        self.sequence = 0
        self.feed(0.3)
        self.assertEqual(self.read(after)["session"], "restart")
        self.assertIsNone(next_frame["stats"])
        self.assertFalse(self.camera.trials)
        self.assertIsNone(self.camera.active)

    def test_live_wait_disconnect(self) -> None:
        """等候中的视频墙请求在被回收时不返回旧画面。"""
        live = {"mode": "live", "published": None, "after": {"session": self.camera.session, "sequence": 1}}
        self.assertEqual(self.read(live, self.camera.stop), {"error": "offline"})

    def test_applied_requires_observation(self) -> None:
        """缓存帧不能替新版本确认，首次实际处理的空画面也有效，并保留首次生效时间。"""
        raw = self.read({"mode": "reference", "published": self.release})
        self.assertIsNone(raw["applied"])
        self.assertIsNone(raw["stats"])
        first = self.read(self.published, lambda: self.feed(None))
        self.assertGreater(first["sequence"], raw["sequence"])
        self.assertEqual(first["stats"]["people"], [])
        self.assertEqual(first["applied"], {"version": 2, "at": first["at"]})
        self.feed(0.3)
        self.assertEqual(self.read(self.published)["applied"], first["applied"])

    def test_trials_are_independent(self) -> None:
        """正式版进一人，反向试算出一人，远处的试算无过线。修改一条试算只重置自身。"""
        reverse = {"published": self.release, "mode": "trial", "trialId": "A", "rule": rule(reverse=True)}
        far = {"published": self.release, "mode": "trial", "trialId": "B", "rule": rule(y=0.9)}
        first = self.read(self.published, lambda: self.feed(0.2))
        self.read(reverse, lambda: self.feed(0.2))
        self.read(far, lambda: self.feed(0.2))
        for y in (0.3, 0.6, 0.7):
            self.feed(y)
        for data, expected in [(self.published, (1, 0)), (reverse, (0, 1)), (far, (0, 0))]:
            result = self.read(data)
            self.assertEqual((result["stats"]["entered"], result["stats"]["exited"]), expected)
            self.assertEqual(result["applied"], first["applied"])

        # 另一会话随后也跨过自己的门线，重设 A 不能清除 B 或正式版的累计。
        self.feed(0.95)
        self.feed(0.98)
        changed = self.read({**reverse, "rule": rule()}, lambda: self.feed(0.98))
        self.assertEqual((changed["stats"]["entered"], changed["stats"]["exited"]), (0, 0))
        self.assertEqual(self.read(far)["stats"]["entered"], 1)
        self.assertEqual(self.read(self.published)["stats"]["entered"], 1)

    def test_trial_without_publication(self) -> None:
        """只有试算时，产生的统计不能被误报成已发布版本的生效确认。"""
        trial = {"mode": "trial", "trialId": "A", "published": None, "rule": rule()}
        result = self.read(trial, lambda: self.feed(0.2))
        self.assertIsNone(result["applied"])
        self.assertEqual(result["stats"]["people"], [{"id": 1, "dwell": {}}])

    def test_size_mismatch(self) -> None:
        """宽、高和同宽高比的不同分辨率均严格校验，错误版本不确认，不妨碍匹配的试算。"""
        for version, size in enumerate([(1281, 720), (1280, 721), (640, 360)], 2):
            with self.subTest(size=size):
                invalid = {**rule(), "width": size[0], "height": size[1]}
                release = {"version": version, "rule": invalid}
                data = {"mode": "published", "version": version, "published": release}
                self.assertEqual(self.read(data), {"error": "size"})
                trial = {"published": release, "mode": "trial", "trialId": "A", "rule": rule()}
                self.feed(0.3)
                self.assertIsNone(self.read(trial, lambda: self.feed(0.3))["applied"])
                self.assertEqual(self.read({**trial, "rule": invalid}), {"error": "size"})

    def test_superseded_and_late_requests(self) -> None:
        """等待中的旧请求、迟到的旧版本和空版本均不得降级已经切换的正式规则。"""
        newer = {"mode": "published", "version": 4, "published": {"version": 4, "rule": rule(reverse=True)}}

        def publish() -> None:
            """模拟第二个请求在首个请求等待新帧时完成发布。"""
            self.read({"mode": "reference", "published": newer["published"]})
            self.feed(0.2)

        self.assertEqual(self.read(self.published, publish), {"error": "version"})
        current = self.read(newer)
        self.assertEqual(current["applied"], {"version": 4, "at": current["at"]})
        self.assertEqual(self.read(self.published), {"error": "version"})
        self.assertEqual(self.read({"mode": "reference", "published": None}), {"error": "version"})
        self.assertEqual(self.read(newer), current)

    def test_time_jump_starts_fresh_session(self) -> None:
        """视频时间突然跳变时真实调度循环重置正式版与试算，新的生效时刻来自断点后的帧。"""
        reverse = {"published": self.release, "mode": "trial", "trialId": "A", "rule": rule(reverse=True)}
        self.read(reverse, lambda: self.feed(0.2))
        for y in (0.3, 0.6, 0.7):
            self.feed(y)
        self.assertEqual(self.read(reverse)["stats"]["exited"], 1)
        self.assertEqual(self.read(self.published)["stats"]["entered"], 1)
        old_session = self.camera.session
        frames = iter([(0.75, 99006), (2.0, 99007)])

        def next_frame(_timeout: float | None) -> None:
            """同步提供两张占位画面，消费完毕后停止循环。"""
            item = next(frames, None)
            if item is None:
                self.camera.alive = False
            else:
                pts, at = item
                self.camera.pending = Mock(width=1280, height=720), pts, at

        with (
            patch.object(self.camera.condition, "wait", side_effect=next_frame),
            patch.object(worker.Tracker.return_value, "update", return_value=[]),
            patch.object(worker.cv2, "imencode", return_value=(True, b"jpeg")),
        ):
            self.camera._analyze()
        self.assertNotEqual(self.camera.session, old_session)
        for calculation in (self.camera.active, self.camera.trials["A"]):
            self.assertEqual(calculation.applied_at, 99007)
            self.assertEqual((calculation.stats["entered"], calculation.stats["exited"]), (0, 0))

    def test_stale_frame_and_disconnect(self) -> None:
        """旧画面不会被当成最新帧返回，断流唤醒请求后不沿用上次统计。"""
        self.read(self.published, lambda: self.feed(0.2))
        self.clock.time.return_value += 2
        self.assertEqual(self.read(self.published, self.camera.stop), {"error": "offline"})
        self.assertEqual(self.read(self.published), {"error": "offline"})


class TestPool(unittest.TestCase):
    """使用真实的机位池调度，不启动媒体线程。"""

    def test_priority(self) -> None:
        """直播不能互相挤掉。显式请求只淘汰最久未用的直播，保护标定直至空闲期结束。"""
        with (
            patch.object(worker.threading.Thread, "start"),
            patch.object(worker.Camera, "read", return_value={}),
            patch.object(worker, "time") as clock,
        ):
            pool = worker.Pool({"model": "", "paths": list("abcdef"), "user": "", "password": ""})

            def view(path: str, mode: str = "live") -> dict:
                """每次请求间隔 0.1 秒，保证淘汰顺序确定。"""
                clock.monotonic.return_value += 0.1
                return pool.read({"path": path, "cameraId": path, "mode": mode})

            clock.monotonic.return_value = 100.0
            view("a", "reference")
            for path in "bcd":
                view(path)
            view("b")
            victim = pool.cameras["c", "c"]
            self.assertEqual(view("e"), {"error": "busy"})
            self.assertEqual(view("e", "trial"), {})
            self.assertFalse(victim.alive)
            self.assertEqual(len(pool.cameras), worker.MAX_STREAMS)
            for path in "bd":
                view(path, "published")
            view("a")
            self.assertEqual(view("f", "reference"), {"error": "busy"})
            clock.monotonic.return_value += worker.IDLE_SECONDS - 1
            for path in "bde":
                view(path, "trial")
            view("a")
            self.assertEqual(view("f", "reference"), {})
            self.assertNotIn(("a", "a"), pool.cameras)
            self.assertEqual(len(pool.cameras), worker.MAX_STREAMS)


if __name__ == "__main__":
    unittest.main()
