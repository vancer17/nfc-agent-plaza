"""计划文件与时钟的共同准入条件。只允许长期模式在单纯校时后重建已释放的运行资源。"""

import time
from pathlib import Path

from camera_edge.config import private_dir

from .config import Plan, load_plan


def _stamp(path: Path) -> tuple[int, ...]:
    """区分原地修改、权限变化、删除和等内容的原子替换。"""
    info = path.lstat()
    return (info.st_dev, info.st_ino, info.st_ctime_ns, info.st_mtime_ns, info.st_uid, info.st_mode, info.st_size)


def _marker(path: Path | None) -> tuple[int, ...] | None:
    """普通运行时冻结维护记录的身份，尚无记录时也要识别后续首次进入维护。"""
    try:
        return _stamp(path) if path is not None else None
    except FileNotFoundError:
        return None


class PlanGuard:
    """固定本轮授权和时钟锚点。文件撤销不可恢复，时钟跳变也必须先清空旧会话。"""

    def __init__(self, config: Path, runtime: Path, plan: Plan, *, install: bool = False,
                 candidate: Path | None = None) -> None:
        """校验读取期间未更换计划。运行期间只比较文件身份，不逐帧反序列化。"""
        self.path, self.runtime, self.plan = config, runtime, plan
        self.stamp = _stamp(config)
        self.candidate, self.approval = candidate, _marker(candidate)
        if candidate and self.approval is None:
            raise PermissionError("缺少核准候选")
        # 独占取景会自行创建待复核标记。普通服务在运行或校时期间看到标记变动必须停止。
        self.marker = None if install else config.parent / f".maintenance.{plan.shop}.{plan.gateway}.json"
        self.maintenance = _marker(self.marker)
        self.revoked = False
        self.anchor = time.time() - time.clock_gettime(time.CLOCK_BOOTTIME)
        self._previous: float | None = None
        self._candidate: tuple[float, float] | None = None
        if load_plan(config) != plan or not self.unchanged():
            raise PermissionError("授权计划已更新")

    def unchanged(self) -> bool:
        """撤权优先于恢复，检测到任一文件或目录不可用后不再重新接受原计划。"""
        if not self.revoked:
            try:
                private_dir(self.path.parent)
                private_dir(self.runtime)
                if self.candidate:
                    private_dir(self.candidate.parent)
                if (_stamp(self.path) == self.stamp and _marker(self.marker) == self.maintenance
                        and _marker(self.candidate) == self.approval):
                    return True
            except (OSError, ValueError):
                pass
            self.revoked = True
        return False

    def active(self) -> bool:
        """墙钟变化超过半秒时暂停。回拨后不得重用尚未追平的观测秒和已过期的授权。"""
        now = time.time()
        if not self.unchanged() or not self.plan.active(now) or self._previous is not None:
            return False
        predicted = self.anchor + time.clock_gettime(time.CLOCK_BOOTTIME)
        if abs(now - predicted) > .5:
            self._previous = predicted
            return False
        return True

    def recovering(self) -> bool:
        """限时计划和授权文件变化不会进入自动恢复。"""
        return (self._previous is not None and self.plan.mode == "continuous"
                and self.plan.active(time.time()) and self.unchanged())

    def resume(self) -> bool:
        """调用方须先停止旧工作线程。连续稳定两秒后再核对完整授权，随后才能重建。"""
        if not self.recovering() or self._previous is None:
            return False
        now = time.time()
        boot = time.clock_gettime(time.CLOCK_BOOTTIME)
        offset = now - boot
        if self._candidate is None or abs(self._candidate[0] - offset) > .5:
            self._candidate = offset, boot
            return False
        if boot - self._candidate[1] < 2 or now < self._previous:
            return False
        try:
            if load_plan(self.path) != self.plan or not self.unchanged():
                self.revoked = True
                return False
        except (OSError, ValueError, TypeError, RecursionError):
            self.revoked = True
            return False
        self.anchor = offset
        self._previous = self._candidate = None
        return self.active()
