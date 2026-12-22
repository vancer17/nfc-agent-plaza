"""安装资源预算边界。只执行安装脚本内的权威计算片段，不安装程序或写入系统单元。"""

import subprocess
import sys
import unittest
from pathlib import Path


class InstallBudgetTests(unittest.TestCase):
    """默认配额与显式配额都受同一个剩余 CPU 上限约束。"""

    def budget(self, peak: str, cores: int, requested: str = "") -> subprocess.CompletedProcess[str]:
        """隔离运行原脚本的纯预算计算，不复制公式或执行安装流程。

        :param peak: 其他业务的整机峰值百分比。
        :param cores: 本例的逻辑处理器数。
        :param requested: 显式 systemd CPUQuota 百分数，空串使用默认值。
        :returns: 计算输出或参数拒绝原因。
        """
        script = (Path(__file__).resolve().parents[1] / "traffic-install.sh").read_text()
        calculation = script.split("<<'PY'\n", 1)[1].split("\nPY\n", 1)[0]
        return subprocess.run([sys.executable, "-I", "-", peak, str(cores), requested],
                              input=calculation, text=True, capture_output=True, timeout=5, check=False)

    def test_default_and_explicit_budget(self) -> None:
        """默认保守预算保持不变，显式 500% 可在足够余量内重现。"""
        cases = [("50", 12, "", 240), ("20", 12, "", 240), ("65", 12, "", 60),
                 ("20", 12, "500", 500), ("20", 12, "600", 600), ("50", 12, "240", 240),
                 ("20.5", 12, "594", 594), ("69.9", 12, "", 1)]
        for peak, cores, requested, expected in cases:
            with self.subTest(peak=peak, cores=cores, requested=requested):
                result = self.budget(peak, cores, requested)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout, f"{expected}\n")

    def test_remaining_capacity_cannot_be_overridden(self) -> None:
        """指定配额也不能侵占 70% 总预算之外的资源，无整百分数余量时拒绝。"""
        for peak, quota in (("50", "500"), ("20", "601"), ("20.5", "595"), ("69.99", "")):
            with self.subTest(peak=peak, quota=quota):
                result = self.budget(peak, 12, quota)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")

    def test_nonfinite_peak_and_invalid_integer_are_rejected(self) -> None:
        """非有限峰值与不合法的配额文本不能进入 systemd 单元或预算文件。"""
        for peak in ("NaN", "inf", "-inf", "-1", "70", "not-a-number"):
            with self.subTest(peak=peak):
                self.assertNotEqual(self.budget(peak, 12, "500").returncode, 0)
        for quota in ("0", "-1", "+500", "500.0", "500%", "NaN", "inf", "5e2", " 500", "500\n",
                      "٥٠٠", "0500", "9" * 5000):
            with self.subTest(quota=quota[:20]):
                result = self.budget("20", 12, quota)
                self.assertNotEqual(result.returncode, 0)
                self.assertEqual(result.stdout, "")
