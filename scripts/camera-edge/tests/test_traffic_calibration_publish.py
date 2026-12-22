"""单镜标定的全计划校验与发布验收。使用临时进程、实际文件锁和 SQLite，不读取本机部署。"""

import json
import os
import select
import subprocess
import sys
import unittest
from importlib.util import find_spec
from pathlib import Path
from tempfile import TemporaryDirectory

if find_spec("cv2") is None:
    raise unittest.SkipTest("标定发布使用客流 CPU 环境")

from tests.sharing_fixture import seconds, seed
from traffic import SharingStore, SourceInvalid
from traffic.calibration_journal import Journal
from traffic.calibration_plan import Document, progress, snapshot
from traffic.calibration_publish import MONITOR, TRAFFIC, Publisher, Services
from traffic.calibration_receipt import receipt_name
from traffic.config import load_plan
from traffic.maintenance import camera_access, review
from traffic.store import Store
from traffic.types import HeatDelta

_START = 1_800_000_000  # 合成授权窗口，精确对齐 UTC 五分钟。
_KEY = "synthetic-job-1"  # 临时控制器的幂等键。
_UNITS = frozenset({TRAFFIC, MONITOR})  # 验收只能创建以下两个替身进程。


def _rect(x1: float, x2: float, y1: float = 0, y2: float = 1) -> list[list[float]]:
    """创建测试画幅内的排除区、统计区或确认区。

    :param x1: 左侧边界。
    :param x2: 右侧边界。
    :param y1: 上边界。
    :param y2: 下边界。
    :returns: 简单矩形。
    """
    return [[x1, y1], [x1, y2], [x2, y2], [x2, y1]]


def _gate() -> Document:
    """构造两侧分离的合法门线。

    :returns: 与前端传输一致的 JSON 对象。
    """
    return {"key": "front", "line": [[.5, .2], [.5, .8]], "outside": _rect(.1, .4), "inside": _rect(.6, .9)}


def _write(path: Path, payload: Document) -> None:
    """只在独占临时目录创建私有配置。

    :param path: 临时配置路径。
    :param payload: 合成配置数据。
    """
    path.write_text(json.dumps(payload))
    path.chmod(0o600)


class _Processes(Services):
    """实际启动的两个临时进程，隔离受测控制器与本机 systemd。"""

    def __init__(self, root: Path) -> None:
        """记录测试特有状态，不加载任何服务单元。

        :param root: 仅供合成进程使用的私有目录。
        """
        self.root = root
        self.children: dict[str, subprocess.Popen[str]] = {}
        self.versions: dict[str, str] = {}
        self.fail_stop = False
        self.fail_start = False
        self.power_loss = False

    def running(self) -> frozenset[str]:
        """读取真实子进程存活状态。

        :returns: 当前仍在运行的临时服务。
        """
        return frozenset(unit for unit, process in self.children.items() if process.poll() is None)

    def _reply(self, unit: str) -> str:
        """限定进程启动或提交等待时长。

        :param unit: 受测临时单元名。
        :returns: 已加载版本或写入回执。
        """
        output = self.children[unit].stdout
        if not output or not select.select([output], [], [], 8)[0]:
            raise TimeoutError("合成服务未确认")
        reply = output.readline().strip()
        if not reply:
            raise RuntimeError("合成进程启动失败")
        return reply

    def start(self, units: frozenset[str]) -> None:
        """等待子进程验证计划并持有读锁后，记录实际加载版本。

        :param units: 本次需要恢复的合成进程。
        """
        if not units <= _UNITS or units & self.running():
            raise AssertionError("不可重启已运行的单元或操作其他进程")
        if self.fail_start:
            raise OSError("启动失败")
        for unit in sorted(units):
            command = [sys.executable, "-B", "-m", "tests.calibration_worker", str(self.root),
                       "analysis" if unit == TRAFFIC else "monitor"]
            self.children[unit] = subprocess.Popen(command, stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
            self.versions[unit] = self._reply(unit)

    def stop(self, units: frozenset[str]) -> None:
        """通过关闭输入使实际进程释放工作目录和数据库。

        :param units: 仅关闭临时进程，绝不执行系统命令。
        """
        if self.fail_stop:
            raise OSError("停止失败")
        for unit in units:
            proc = self.children.pop(unit, None)
            self.versions.pop(unit, None)
            if proc:
                proc.communicate(timeout=8)
        if self.power_loss:
            self.power_loss = False
            raise SystemExit("停止完成后控制器退出")

    def commit(self, second: int, valid: float) -> None:
        """提交合成有效空场或缺测，不伪造进度查询结果。

        :param second: 已完成的计划秒。
        :param valid: 有效观测时长。
        """
        target = self.children[TRAFFIC].stdin
        if target is None:
            raise AssertionError("未启用 P1")
        target.write(f"{second} {valid}\n")
        target.flush()
        if self._reply(TRAFFIC) != "ok":
            raise AssertionError("进度未写入")

    def close(self) -> None:
        """确保故障注入后也能清理仅由本测试创建的进程。"""
        self.fail_stop = self.power_loss = False
        self.stop(frozenset(self.children))


class PublishTests(unittest.TestCase):
    """用独立授权时钟加速五分钟边界，保持正式停止、换版和回读路径。"""

    def setUp(self) -> None:
        """创建同名双通道计划，两个热度排除与物理排除相互独立。"""
        temp = TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.runtime = self.root / "runtime"
        self.runtime.mkdir(0o700)
        self.config = self.root / "config" / "traffic.json"
        self.config.parent.mkdir(0o700)
        self.db = self.root / "traffic.sqlite"
        self.state = self.root / "state"
        _write(self.config, {"shop": "demo", "gateway": "local", "mode": "continuous", "start": _START,
                             "channels": [
            {"id": "door", "label": "同名", "source_id": "a", "revision": 3, "authorized": True, "size": [848, 480],
             "position_regions": [_rect(0, 1)], "heatmap": True, "exclude": [_rect(0, .04)], "heat_exclude": [_rect(.41, .59)]},
            {"id": "hall", "label": "同名", "source_id": "b", "revision": 1, "authorized": True, "size": [848, 480],
             "zones": [{"key": "shelf", "polygon": _rect(0, 1)}]}]})
        self.units = _Processes(self.root)
        self.addCleanup(self.units.close)
        self.now = _START + 100
        self.revoked = False
        self.no_frame = False
        self.no_heat = False
        self.publisher = self._controller()
        self.base = self.publisher.base()
        self.draft = self.publisher.geometry("door")
        self.draft["door"] = _gate()

    def _clock(self) -> float:
        """提供确定性的授权时刻。

        :returns: 合成 UTC 秒。
        """
        return self.now

    def _verify(self, context: Document, stage: str) -> bool:
        """对临时授权和新桥真实加载的版本进行核验。

        :param context: 调度器持有的非秘密测试编号和版本。
        :param stage: 停前、持锁或恢复核验。
        :returns: 当前任务及画面版本是否有效。
        """
        if stage == "running":
            return not self.no_frame and context["publishedVersion"] == self.units.versions[MONITOR]
        if stage == "heat":
            return not self.no_heat and context["publishedVersion"] == self.units.versions[TRAFFIC]
        return not self.revoked and context == {"task": "trial"}

    def _controller(self) -> Publisher:
        """从同一日志目录重新启动发布器。

        :returns: 使用合成服务入口的实际调度器。
        """
        return Publisher(self.config, self.runtime, self.db, self.state, self._verify,
                         services=self.units, clock=self._clock)

    def _publish(self, key: str = _KEY, *, moved: bool = False) -> Document:
        """请求实际预检和持久预约。

        :param key: 幂等键。
        :param moved: 是否核准移动后的新视角。
        :returns: 受理状态。
        """
        preview = self.publisher.preview("door", self.draft, self.base, moved)
        return self.publisher.publish("door", self.draft, self.base, moved, key, {"task": "trial"}, str(preview["digest"]))

    def _tick(self, offset: int, expected: str, key: str = _KEY) -> None:
        """推进模拟时间并读取重新打开日志后的状态。

        :param offset: 距初始计划时间的秒数。
        :param expected: 期望公开状态。
        :param key: 当前任务编号。
        """
        self.now = _START + offset
        self.publisher.tick()
        status = self._controller().job(key)
        self.assertIsNotNone(status)
        self.assertEqual((status or {})["state"], expected)

    def test_geometry_and_mask(self) -> None:
        """校验隐私区不可删除、门线及确认区不可被遮住、热度排除不影响门线。"""
        original = self.publisher.geometry("door")
        result = self.publisher.preview("door", original, self.base)
        self.assertFalse(result["changed"])
        self.assertEqual(result["revision"], 3)
        with self.assertRaises(PermissionError):
            self.publisher.preview("door", dict(self.draft, exclude=[]), self.base)
        for area in (_rect(.42, .58), _rect(.58, .96), _rect(.08, .48)):
            invalid = dict(self.draft, exclude=[_rect(0, .04), area])
            with self.subTest(area=area), self.assertRaisesRegex(ValueError, "可用像素"):
                self.publisher.preview("door", invalid, self.base)
        zones = [{"key": "zone-a", "polygon": _rect(.2, .7)}, {"key": "zone-b", "polygon": _rect(.6, .8)}]
        valid = dict(self.draft, zones=zones, exclude=[_rect(0, .04), _rect(.4, .58, .4, .6)])
        result = self.publisher.preview("door", valid, self.base)
        self.assertEqual(result["channels"], 2)
        self.assertIn("部分被遮挡", str(result["warnings"]))
        self.assertIn("重叠", str(result["warnings"]))
        self.assertEqual(self.publisher.base(), self.base)
        self.assertFalse(self.db.exists())

    def test_malformed_plan(self) -> None:
        """阻断第二通道同键、发散坐标、自交、同侧确认与越权字段。"""
        for malformed in ({"key": "shelf"}, {"line": [[float("nan"), 0], [1, 1]]},
                          {"outside": [[0, 0], [1, 1], [1, 0], [0, 1]]}, {"inside": _rect(.1, .2)}):
            with self.subTest(malformed=malformed), self.assertRaises(ValueError):
                self.publisher.preview("door", dict(self.draft, door={**_gate(), **malformed}), self.base)
        for field in ("authorized", "source_id", "fps", "size", "association", "revision", "heatmap"):
            with self.subTest(field=field), self.assertRaises(ValueError):
                self.publisher.preview("door", dict(self.draft, **{field: False}), self.base)

    def test_position_approval(self) -> None:
        """位置缺证、不可见及完全不相交阻断空间发布，部分覆盖只作明确预警。"""
        for regions in ([], [_rect(0, .02)], [_rect(.94, 1)]):
            with self.subTest(regions=regions), self.assertRaisesRegex(ValueError, "核准"):
                self.publisher.preview("door", dict(self.draft, position_regions=regions), self.base)
        partial = self.publisher.preview("door", dict(self.draft, position_regions=[_rect(.2, .8)]), self.base)
        self.assertIn("部分未核准位置", str(partial["warnings"]))
        # 没有空间规则的旧草稿可继续发布，但绝不继承此前核准范围。
        legacy = {key: value for key, value in self.publisher.geometry("door").items() if key != "position_regions"}
        result = self.publisher.preview("door", legacy, self.base)
        self.assertTrue(result["changed"])
        self.assertIn("尚未核准位置", str(result["warnings"]))

    def test_spatial_receipt_after_view(self) -> None:
        """画面、区域和门线有效秒先后提交，回执必须等待全部分项并再次唤醒。"""
        raw = snapshot(self.config).raw
        rows = raw["channels"]
        assert isinstance(rows, list)
        rows[0]["door"] = _gate()
        rows[0]["zones"] = [{"key": "queue", "polygon": _rect(.2, .8)}]
        _write(self.config, raw)
        plan = load_plan(self.config)
        channel = plan.channels["door"]
        marker = self.db.parent / receipt_name(self.db, channel.key)
        with Store(self.db, plan.shop, plan.gateway) as store:
            store.bind(channel.key, channel.revision, channel.fingerprint, plan.start)
            valid = dict.fromkeys(channel.kinds, 0.)
            valid[channel.view] = .8
            store.write(channel.key, channel.version, _START, "fixture.1", channel.kinds,
                        valid=.8, supplied=True, valid_by_key=valid, heat_valid=0)
            self.assertFalse(progress(self.db, plan, observe=True)["door"].observed)
            first = marker.stat().st_ino
            valid["queue"] = .8
            store.write(channel.key, channel.version, _START + 1, "fixture.2", channel.kinds,
                        valid=.8, supplied=True, valid_by_key=valid, heat_valid=0)
            self.assertFalse(progress(self.db, plan, observe=True)["door"].observed)
            self.assertNotEqual(first, marker.stat().st_ino)
            second = marker.stat().st_ino
            valid["front"] = .8
            store.write(channel.key, channel.version, _START + 2, "fixture.3", channel.kinds,
                        valid=.8, supplied=True, valid_by_key=valid, heat=HeatDelta(), heat_valid=.8)
            self.assertTrue(progress(self.db, plan, observe=True)["door"].observed)
            self.assertNotEqual(second, marker.stat().st_ino)
            third = marker.stat().st_ino
            store.write(channel.key, channel.version, _START + 3, "fixture.4", channel.kinds,
                        valid=.8, supplied=True, valid_by_key=valid, heat=HeatDelta(), heat_valid=.8)
            self.assertEqual(third, marker.stat().st_ino)

    def test_real_restart_and_recovery(self) -> None:
        """真实进程持锁、控制器在停稳后和落地后丢失内存，新版本需同时有遮挡帧和有效分析。"""
        original = snapshot(self.config)
        self.units.start(_UNITS)
        self.units.commit(_START + 99, .8)
        first = self._publish()
        self.assertEqual(first, self._publish())
        with self.assertRaises(FileExistsError):
            self._publish("other-job")
        self._tick(293, "queued")
        self.assertEqual(self.units.running(), _UNITS)
        self.units.power_loss = True
        self.now = _START + 295
        with self.assertRaises(SystemExit):
            self.publisher.tick()
        self.assertFalse(self.units.running())
        self.publisher = self._controller()
        self._tick(296, "switching")
        current = snapshot(self.config)
        self.assertEqual(current.plan.start, _START + 300)
        self.assertEqual(original.row("hall"), current.row("hall"))
        self.assertEqual(original.plan.channels["hall"].fingerprint, current.plan.channels["hall"].fingerprint)
        self.assertEqual(self.config.stat().st_mode & 0o777, 0o600)
        self.publisher = self._controller()
        self._tick(300, "waiting")
        self.assertEqual(self.units.running(), _UNITS)
        self.units.commit(_START + 300, 0)
        self._tick(301, "waiting")
        self.no_frame = True
        self.units.commit(_START + 301, .8)
        self._tick(302, "waiting")
        self.no_frame = False
        self._tick(303, "active")
        log = Journal(self.state).find()
        self.assertIsNotNone(log)
        if log:
            self.assertEqual(log.prior, {"door": _START + 99, "hall": _START + 99})
            self.assertEqual(log.observed, {"door": _START + 301, "hall": _START + 301})
        self.assertEqual(self.publisher.rollback("door"), {"exclude": [_rect(0, .04)], "zones": [],
                                                           "heat_exclude": [_rect(.41, .59)], "position_regions": [_rect(0, 1)]})

    def test_waits_for_current_live_heat(self) -> None:
        """普通与空间桶已有效也需等同版实时热度，不能由离线表或旧图宣布发布成功。"""
        self.units.start(_UNITS)
        self.no_heat = True
        self._publish()
        self._tick(295, "switching")
        self._tick(300, "waiting")
        self.units.commit(_START + 300, .8)
        self._tick(301, "waiting")
        self.no_heat = False
        self._tick(305, "active")

    def test_parked_and_rollback(self) -> None:
        """未启动过 P1 时不新建统计库，旧几何回退使用更高修订，历史任务仍可查询。"""
        self._publish()
        self._tick(295, "switching")
        self._tick(300, "inactive")
        self.base = self.publisher.base()
        self.draft = self.publisher.rollback("door") or {}
        self.assertTrue(self.publisher.preview("door", self.draft, self.base)["sharedRisk"])
        self._publish("rollback-2")
        self._tick(595, "switching", "rollback-2")
        self._tick(600, "inactive", "rollback-2")
        channel = load_plan(self.config).channels["door"]
        self.assertIsNone(channel.door)
        self.assertEqual(channel.revision, 5)
        self.assertFalse(self.units.running())
        self.assertFalse(self.db.exists())
        self.assertEqual((self.publisher.job(_KEY) or {})["revision"], 4)

    def test_maintenance(self) -> None:
        """移机后必须有待核准记录，旧任务不能兼做移动现场核准，核准不启动设备。"""
        with self.assertRaises(PermissionError):
            self._publish(moved=True)
        with camera_access(self.runtime, self.config, load_plan(self.config), task="door"):
            with self.assertRaises(PermissionError):
                self._publish()
            self._publish(moved=True)
        self._tick(296, "switching")
        self._tick(300, "inactive")
        plan = load_plan(self.config)
        records, pending = review(self.config, plan)
        self.assertIsNone(pending)
        self.assertEqual(records["door"].fingerprint, plan.channels["door"].fingerprint)
        self.assertIsNone(self.publisher.rollback("door"))
        self.assertFalse(self.units.running())

    def test_still_installing(self) -> None:
        """未释放取景锁时不换文件，维护标志保持待复核。"""
        plan = load_plan(self.config)
        with camera_access(self.runtime, self.config, plan, task="door"):
            self._publish(moved=True)
            self._tick(296, "failed")
        self.assertEqual(self.publisher.base(), self.base)
        self.assertEqual(review(self.config, plan, "door")[1], "door")

    def test_expired_before_stop(self) -> None:
        """审批身份撤销不应停止仍获准的普通服务。"""
        self.units.start(frozenset({MONITOR}))
        self._publish()
        self.revoked = True
        self._tick(295, "cancelled")
        self.assertEqual(self.publisher.base(), self.base)
        self.assertEqual(self.units.running(), frozenset({MONITOR}))

    def test_unauthorized_restart(self) -> None:
        """切换前 P1 已关闭或设备暂停时不能隐式开启分析。"""
        self.units.start(frozenset({MONITOR}))
        self._publish()
        self._tick(295, "switching")
        self._tick(300, "inactive")
        self.assertEqual(self.units.running(), frozenset({MONITOR}))

    def test_stop_failed(self) -> None:
        """停止失败无法进入写入环节。"""
        self.units.start(frozenset({MONITOR}))
        self.units.fail_stop = True
        self._publish()
        self._tick(295, "failed")
        self.assertEqual(self.publisher.base(), self.base)

    def test_restart_failed(self) -> None:
        """重启失败时不能回滚修订号或把服务提示成已生效。"""
        self.units.start(frozenset({MONITOR}))
        self._publish()
        self._tick(295, "switching")
        self.units.fail_start = True
        self._tick(300, "failed")
        self.assertFalse(self.units.running())
        self.assertEqual(load_plan(self.config).channels["door"].revision, 4)

    def test_readonly_plan(self) -> None:
        """实际文件系统拒绝替换时不修改旧计划。"""
        if os.getuid() == 0:
            self.skipTest("需要非特权账号验证目录拒写")
        self._publish()
        self.config.parent.chmod(0o500)
        try:
            self._tick(295, "failed")
        finally:
            self.config.parent.chmod(0o700)
        self.assertEqual(self.publisher.base(), self.base)

    def test_stale_progress(self) -> None:
        """其他通道已结算的未来秒也能阻止目标机位覆盖旧计划。"""
        self._publish()
        channel = load_plan(self.config).channels["hall"]
        with Store(self.db, "demo", "local") as db:
            db.bind(channel.key, channel.revision, channel.fingerprint, _START)
            db.write(channel.key, channel.version, _START + 300, "fixture.2", channel.kinds)
        self._tick(295, "cancelled")
        self.assertEqual(self.publisher.base(), self.base)

    def test_cross_camera_blocked(self) -> None:
        """已核准交接路线涉及任一端时，单镜工作台不能替代跨镜复核。"""
        route = {"from": "door", "to": "hall", "verified": True, "exit": [.8, 0, 1, 1],
                 "entry": [0, 0, .2, 1], "travel_s": [.5, 2], "offset_s": [0, 0], "uncertainty_s": [.05, .05]}
        _write(self.config, dict(snapshot(self.config).raw, association=route))
        self.base = self.publisher.base()
        with self.assertRaisesRegex(PermissionError, "跨镜"):
            self._publish()

    def test_unchanged_bytes_replaced(self) -> None:
        """文件内容相同但授权文件身份发生变化，旧审批依据不能继续切换。"""
        self._publish()
        replacement = self.config.with_name("new-plan.json")
        replacement.write_bytes(self.config.read_bytes())
        replacement.chmod(0o600)
        replacement.replace(self.config)
        self._tick(295, "cancelled")
        self.assertEqual(self.base, self.publisher.base())

    def test_analysis_paused(self) -> None:
        """P1 其他机位仍在运行，目标机位停用分析时不要求新有效秒。"""
        _write(self.config.parent / "door.operation.json", {"enabled": True, "analyze": False, "restart": ""})
        self.units.start(_UNITS)
        self._publish()
        self._tick(295, "switching")
        self._tick(300, "inactive")
        self.assertEqual(self.units.running(), _UNITS)

    def test_shared_source_reauthorization(self) -> None:
        """用 P2 真实归属、设备和进度核对标定改区后已授权门线失效，新完整窗可交付。"""
        home = self.root / "shared"
        home.mkdir(0o700)
        seed(home, _START)
        seconds(home, _START, _START + 90, entries=3)
        owner = "demo-merchant"
        config, db = home / "traffic.json", home / "traffic.sqlite"
        sharing = SharingStore(config, db, home / "monitor.sqlite", home / "shops.sqlite", "https://a.test")
        old = sharing.sources(owner)[0]["id"]
        pub = Publisher(config, self.runtime, db, self.state, self._verify, services=self.units, clock=self._clock)
        new = dict(pub.geometry("front"), position_regions=[_rect(0, 1)], zones=[{"key": "queue", "polygon": _rect(.2, .7)}])
        preview = pub.preview("front", new, pub.base())
        self.assertTrue(preview["sharedRisk"])
        pub.publish("front", new, pub.base(), False, _KEY, {"task": "trial"}, str(preview["digest"]))
        self.now = _START + 295
        pub.tick()
        self.now += 5
        pub.tick()
        self.assertEqual((pub.job(_KEY) or {})["state"], "inactive")
        self.assertEqual(sharing.sources(owner), [])
        seconds(home, _START + 300, _START + 600, entries=2)
        with self.assertRaises(SourceInvalid):
            sharing.summary(owner, old, _START * 1000, (_START + 600) * 1000)
        current = sharing.sources(owner)[0]["id"]
        self.assertNotEqual(current, old)
        result = sharing.summary(owner, current, (_START + 300) * 1000, (_START + 600) * 1000)
        self.assertEqual((result["state"], result["entries"]), ("complete", 2))

    def test_scheduled(self) -> None:
        """限时计划生效时不能扩大授权窗口，过晚则拒绝。"""
        original = snapshot(self.config).raw
        del original["mode"]
        _write(self.config, dict(original, end=_START + 300))
        self.base = self.publisher.base()
        with self.assertRaises(ValueError):
            self._publish()
        _write(self.config, dict(original, end=_START + 600))
        self.base = self.publisher.base()
        self._publish()
        self._tick(295, "switching")
        self._tick(300, "inactive")
        self.assertEqual(load_plan(self.config).end, _START + 600)
