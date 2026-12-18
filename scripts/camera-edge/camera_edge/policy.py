"""经营诊断在共用机器上的采样预算。使用全机占用与本地帧龄，避免把限流误认为离店。"""

import math
from dataclasses import dataclass
from pathlib import Path

from .config import Channel


def cpu_ticks() -> tuple[int, int]:
    """读取 Linux 整机累计计数，避免重复计算 guest 与 guest_nice。"""
    with Path("/proc/stat").open() as file:
        fields = [int(n) for n in file.readline().split()[1:9]]
    return sum(fields), fields[3] + fields[4]


def cpu_percent(old: tuple[int, int], new: tuple[int, int]) -> float:
    """用相邻两次总时钟和空闲时钟差计算 CPU 忙碌比例。"""
    total = max(1, new[0] - old[0])
    return min(100.0, max(0.0, 100 * (1 - (new[1] - old[1]) / total)))


def p95(values: list[float]) -> float:
    """输出有界时间窗的最近秩 P95，空窗不触发帧龄保护。"""
    return sorted(values)[math.ceil(len(values) * 0.95) - 1] if values else 0.0


@dataclass
class Budget:
    """每五秒评估一次，高压持续三十秒降一档，低压持续五分钟后逐档恢复。"""

    level: int = 0
    high: int = 0
    low: int = 0

    def update(self, cpu: float, age_ms: float) -> None:
        """使用不同的触发与恢复条件，避免短时高峰反复切换。"""
        self.high = self.high + 1 if cpu > 75 or age_ms > 500 else 0
        self.low = self.low + 1 if cpu < 60 and age_ms < 300 else 0
        if self.high >= 6:
            self.level = min(2, self.level + 1)
            self.high = 0
        if self.low >= 60:
            self.level = max(0, self.level - 1)
            self.low = 0

    def rate(self, channel: Channel) -> int:
        """首档仅减低非入口检测频率，持续过载再保护主机，至少保留 1 fps。"""
        steps = max(0, self.level - int(channel.entrance))
        return max(1, channel.fps >> steps)


def capacity(cpu_model: str, cpus: int, peak: float) -> dict[str, object]:
    """将现场业务峰值折算成安装预算。只有同款全核主机采用已标定的轻量检测系数。"""
    share = max(0.0, 70.0 - peak)
    quota = math.floor(share * cpus)
    estimates: dict[str, int] = {}
    if "i5-12490F" in cpu_model and cpus == 12:
        # 20% CPU 限额下，取校准组单路 1 秒 CPU 占用 P95 与每帧平均处理毫秒，向上取整。
        for profile, units, fps, ms in (
            ("720p10_5", 19, 5, 13),  # 原生辅码流。
            ("1296p20_5", 32, 5, 14),  # 仅有主码流。
            ("720p10_10", 32, 10, 13),  # 入口加帧。
        ):
            estimates[profile] = min(quota * 80 // (100 * units), 700 // (fps * ms))
    return {"logical_cpus": cpus, "baseline_p95_pct": peak, "reserved_pct": 30,
            "systemd_quota_pct": quota, "reference_detection_limits": estimates,
            "requires_calibration": not estimates}


def service_usage() -> tuple[int, int, int] | None:
    """读取专用 systemd 用户单元的进程组资源，前台运行时不把整个终端算入服务。"""
    try:
        for line in Path("/proc/self/cgroup").read_text().splitlines():
            if line.startswith("0::/") and line.endswith("/nfc-camera-edge.service"):
                group = Path("/sys/fs/cgroup") / line[4:]
                cpu = dict(item.split() for item in (group / "cpu.stat").read_text().splitlines())
                memory = int((group / "memory.current").read_text())
                return int(cpu["usage_usec"]), int(cpu["nr_throttled"]), memory
    except (OSError, KeyError, ValueError):
        return None
    return None
