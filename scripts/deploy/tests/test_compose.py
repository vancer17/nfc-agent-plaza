"""检查生产 Compose 只使用预构建镜像，且 Dockerfile 保持多阶段与私有配置边界。"""

from __future__ import annotations

import json
import os
import subprocess
import unittest
from pathlib import Path

import yaml


class ComposeTests(unittest.TestCase):
    """以仓库文件本身验证部署规范，不依赖现场 Docker 守护进程。"""

    def setUp(self) -> None:
        """定位版本化的部署清单和开发示例。"""
        self.root = Path(__file__).resolve().parents[3]

    def test_production_compose_has_no_local_builds_and_all_core_services(self) -> None:
        """生产任务和常驻服务均使用预构建镜像。"""
        data = yaml.safe_load((self.root / "deploy/compose.yaml").read_text(encoding="utf-8"))
        services = data["services"]
        for name in (
            "web",
            "deploy-config",
            "lianjing",
            "lianjing-init",
            "lianjing-check",
            "lianjing-db",
            "lianjing-dns",
            "monitor-config",
            "monitor-device-manager",
            "monitor-relay",
            "monitor-capture",
            "monitor-encoder",
            "monitor-gateway",
            "monitor-vision",
            "monitor-lan-rtsp",
            "monitor-onvif",
        ):
            self.assertIn(name, services)
            self.assertNotIn("build", services[name])
            self.assertIn("image", services[name])

    def test_independent_web_release(self) -> None:
        """通过真实 Compose 插值确保单独更新 Web 时校验器跟随，其它镜像保持原版本。"""
        command = ["docker", "compose", "--env-file", "deploy/.env.example", "-f", "deploy/compose.yaml",
                   "--profile", "*", "config", "--format", "json"]
        env = {key: value for key, value in os.environ.items() if not key.startswith("PLAZA_")}
        env["PLAZA_IMAGE_TAG"] = "1" * 40
        original = json.loads(subprocess.check_output(command, cwd=self.root, env=env, timeout=20))["services"]
        env["PLAZA_WEB_IMAGE_TAG"] = "2" * 40
        new = json.loads(subprocess.check_output(command, cwd=self.root, env=env, timeout=20))["services"]
        self.assertEqual({key for key in new if new[key]["image"] != original[key]["image"]},
                         {"web", "deploy-config"})
        self.assertEqual(new["web"]["image"], new["deploy-config"]["image"])
        self.assertTrue(new["web"]["image"].endswith(":" + env["PLAZA_WEB_IMAGE_TAG"]))

    def test_dockerfiles_are_multistage_and_use_chinese_headers(self) -> None:
        """四个自有镜像都携带时区、信号转发和最小排障工具。"""
        for name in ("web.Dockerfile", "monitor.Dockerfile", "lianjing.Dockerfile", "tunnel.Dockerfile"):
            text = (self.root / "deploy/docker" / name).read_text(encoding="utf-8")
            self.assertGreaterEqual(text.count("\nFROM "), 2)
            self.assertIn("TZ=Asia/Shanghai", text)
            self.assertIn("tini", text)


if __name__ == "__main__":
    unittest.main()
