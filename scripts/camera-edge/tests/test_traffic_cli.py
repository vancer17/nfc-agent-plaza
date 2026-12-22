"""客流离线安装与命令行边界。全程使用临时用户目录，不调用系统服务。"""

import json
import os
import shutil
import subprocess
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

from traffic import Store


class TrafficCommands(unittest.TestCase):
    """独立启动解释器，检查推理入口和非推理入口各自所需的依赖。"""

    def setUp(self) -> None:
        """为每次命令创建一个私有计划和独立的用户目录。"""
        self.root = Path(self.enterContext(TemporaryDirectory()))
        self.config = self.root / "plan.json"
        self.config.write_text(json.dumps({
            "shop": "sample", "gateway": "local", "start": 10, "end": 12,
            "channels": [{"id": "door", "source_id": "camera-a", "revision": 1,
                          "authorized": True, "size": [1280, 720]}],
        }))
        self.config.chmod(0o600)
        self.env = {**os.environ, "HOME": str(self.root)}

    def test_query_without_analysis(self) -> None:
        """独立查询已存在的统计库，禁止装载检测、跟踪或原生插件。"""
        db = self.root / "report.sqlite"
        with Store(db, "sample", "local"):
            pass
        command = """
import runpy
import sys

runpy.run_module("traffic", run_name="__main__")
if {"gi", "trackers", "traffic.inference", "traffic.tracking"} & sys.modules.keys():
    raise RuntimeError("查询加载了推理依赖")
"""
        result = subprocess.run(
            [sys.executable, "-B", "-c", command, "--config", self.config, "--db", db, "query"],
            env=self.env, stdout=subprocess.PIPE, check=True, timeout=15,
        )
        self.assertEqual(json.loads(result.stdout), [])

    @unittest.skipUnless(os.environ.get("TRAFFIC_TEST_MODELS"), "需离线模型和正式 CPU 插件")
    def test_check_default_model(self) -> None:
        """从默认目录预检真实模型和机位，仅核验计划，不创建业务库。"""
        folder = self.root / ".local/share/nfc-camera-traffic/models"
        folder.mkdir(parents=True)
        for name in ("yolox_s.xml", "yolox_s.bin"):
            shutil.copyfile(Path(os.environ["TRAFFIC_TEST_MODELS"]) / name, folder / name)
        result = subprocess.run(
            [sys.executable, "-B", "-m", "traffic", "--config", self.config, "check"],
            env=self.env, stdout=subprocess.PIPE, check=True, timeout=30,
        )
        self.assertEqual(list(json.loads(result.stdout)["channels"]), ["door"])
        self.assertFalse((self.root / ".local/state/nfc-camera-traffic").exists())

    @unittest.skipIf(os.getuid() == 0, "离线安装仅允许普通账号")
    def test_invalid_archive(self) -> None:
        """无效归档在执行前被拒绝，失败清理仅限于新建目录。"""
        archive = self.root / "traffic-cpu.tar"
        archive.write_bytes(b"truncated")
        app = self.root / "app"
        script = Path(__file__).resolve().parents[1] / "traffic-runtime.sh"
        command = ["bash", str(script), str(app), str(self.root)]
        result = subprocess.run(command, env=self.env, capture_output=True, check=False, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertFalse(app.exists())
        app.mkdir()
        marker = app / "marker"
        marker.write_text("keep")
        result = subprocess.run(command, env=self.env, capture_output=True, check=False, timeout=10)
        self.assertNotEqual(result.returncode, 0)
        self.assertEqual(marker.read_text(), "keep")
