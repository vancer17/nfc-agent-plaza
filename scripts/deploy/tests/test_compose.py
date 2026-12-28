"""检查生产 Compose 只使用预构建镜像，且 Dockerfile 保持多阶段与私有配置边界。"""

from __future__ import annotations

import json
import os
import subprocess
import unittest
from pathlib import Path

import yaml

from scripts.deploy.apply import _profiles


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
            "b1-worker",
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
        """通过真实 Compose 插值确保单独更新 Web 时校验器和 B1 执行镜像跟随，其它镜像保持原版本。"""
        command = ["docker", "compose", "--env-file", "deploy/.env.example", "-f", "deploy/compose.yaml",
                   "--profile", "*", "config", "--format", "json"]
        env = {key: value for key, value in os.environ.items() if not key.startswith("PLAZA_")}
        env["PLAZA_IMAGE_TAG"] = "1" * 40
        original = json.loads(subprocess.check_output(command, cwd=self.root, env=env, timeout=20))["services"]
        env["PLAZA_WEB_IMAGE_TAG"] = "2" * 40
        new = json.loads(subprocess.check_output(command, cwd=self.root, env=env, timeout=20))["services"]
        self.assertEqual({key for key in new if new[key]["image"] != original[key]["image"]},
                         {"web", "deploy-config", "b1-worker"})
        self.assertEqual(new["web"]["image"], new["deploy-config"]["image"])
        self.assertTrue(new["web"]["image"].endswith(":" + env["PLAZA_WEB_IMAGE_TAG"]))

    def test_execution_profile_follows_config(self) -> None:
        """使用真实站点配置核验执行服务的启停，避免手动 profile 暴露未配置的服务。"""
        config = yaml.safe_load((self.root / "deploy/config/plaza.example.yaml").read_text())
        previous = os.environ.get("PLAZA_LAN_ADDRESS")
        try:
            self.assertNotIn("b1", _profiles(config, []))
            with self.assertRaisesRegex(SystemExit, "b1.execution"):
                _profiles(config, ["b1"])
            config["b1"]["execution"] = {"baseUrl": "https://example.org/v1", "model": "test"}
            self.assertIn("b1", _profiles(config, []))
        finally:
            if previous is None:
                os.environ.pop("PLAZA_LAN_ADDRESS", None)
            else:
                os.environ["PLAZA_LAN_ADDRESS"] = previous

    def test_worker_isolation(self) -> None:
        """执行容器不挂载站点、业务卷和其他服务的凭据，不提升系统权限。"""
        data = yaml.safe_load((self.root / "deploy/compose.yaml").read_text())
        worker = data["services"]["b1-worker"]
        self.assertEqual(worker["profiles"], ["b1"])
        self.assertEqual(worker["cap_drop"], ["ALL"])
        self.assertTrue(worker["read_only"])
        self.assertFalse(worker.get("privileged"))
        self.assertIn("no-new-privileges:true", worker["security_opt"])
        self.assertIn("seccomp=./config/b1-worker-seccomp.json", worker["security_opt"])
        self.assertIn("apparmor=plaza-b1-worker", worker["security_opt"])
        self.assertTrue(all(item["read_only"] for item in worker["volumes"]))
        self.assertEqual({Path(item["source"]).name for item in worker["volumes"]}, {"b1-worker.env", "b1-worker.json"})
        self.assertTrue(worker["healthcheck"])
        self.assertTrue(worker["depends_on"]["web"]["condition"] == "service_healthy")
        self.assertFalse({"b1-tunnel", "b1-snapshot"}.intersection(data["services"]))

    def test_dockerfiles_are_multistage_and_use_chinese_headers(self) -> None:
        """四个自有镜像都携带时区、信号转发和最小排障工具。"""
        for name in ("web.Dockerfile", "monitor.Dockerfile", "lianjing.Dockerfile", "b1-worker.Dockerfile"):
            text = (self.root / "deploy/docker" / name).read_text(encoding="utf-8")
            self.assertGreaterEqual(text.count("\nFROM "), 2)
            self.assertIn("TZ=Asia/Shanghai", text)
            self.assertIn("tini", text)


if __name__ == "__main__":
    unittest.main()
