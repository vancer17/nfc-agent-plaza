"""检查生产 Compose 只使用预构建镜像，且 Dockerfile 保持多阶段与私有配置边界。"""

from __future__ import annotations

import json
import os
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml

from scripts.deploy.apply import _prepare, _profiles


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
        env["PLAZA_STATE_ROOT"] = "/var/lib/plaza-test-state"
        original = json.loads(subprocess.check_output(command, cwd=self.root, env=env, timeout=20))["services"]
        env["PLAZA_WEB_IMAGE_TAG"] = "2" * 40
        new = json.loads(subprocess.check_output(command, cwd=self.root, env=env, timeout=20))["services"]
        self.assertEqual({key for key in new if new[key]["image"] != original[key]["image"]},
                         {"web", "deploy-config", "b1-worker"})
        self.assertEqual(new["web"]["image"], new["deploy-config"]["image"])
        self.assertTrue(new["web"]["image"].endswith(":" + env["PLAZA_WEB_IMAGE_TAG"]))
        # 同时检查父目录挂载，防止其他服务通过共享卷间接访问持久线程。
        threads = Path(env["PLAZA_STATE_ROOT"]) / "b1-threads"
        readers = {name for name, spec in new.items() for mount in spec.get("volumes", [])
                   if mount["type"] == "bind" and threads.is_relative_to(mount["source"])}
        self.assertEqual(readers, {"web", "b1-worker"})

    def test_thread_directory_is_private(self) -> None:
        """发布预检创建独立线程目录，再次发布时也须验证其权限。"""
        with TemporaryDirectory() as folder:
            state, secrets = Path(folder) / "state", Path(folder) / "secrets"
            _prepare(state, secrets)
            threads = state / "b1-threads"
            self.assertTrue(threads.is_dir())
            self.assertEqual(threads.stat().st_mode & 0o777, 0o700)
            self.assertFalse((state / "shop-data/b1-threads").exists())
            threads.chmod(0o755)
            with self.assertRaisesRegex(SystemExit, "b1-threads"):
                _prepare(state, secrets)

    def test_execution_profile_follows_config(self) -> None:
        """使用真实站点配置核验执行服务的启停，避免手动 profile 暴露未配置的服务。"""
        config = yaml.safe_load((self.root / "deploy/config/plaza.example.yaml").read_text())
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        policy = Path(folder.name) / "b1.yaml"
        previous = os.environ.get("PLAZA_LAN_ADDRESS")
        try:
            self.assertNotIn("b1", _profiles(config, [], policy))
            with self.assertRaisesRegex(SystemExit, "b1.execution"):
                _profiles(config, ["b1"], policy)
            policy.write_bytes((self.root / "deploy/config/b1.example.yaml").read_bytes())
            policy.chmod(0o600)
            self.assertNotIn("b1", _profiles(config, [], policy))
            isolated = yaml.safe_load(policy.read_bytes())
            isolated["b1"]["execution"] = {"baseUrl": "https://example.org/v1", "model": "test"}
            policy.write_text(yaml.safe_dump(isolated))
            self.assertIn("b1", _profiles(config, [], policy))
            config["b1"] = isolated["b1"]
            with self.assertRaisesRegex(SystemExit, "b1.yaml"):
                _profiles(config, [], policy)
        finally:
            if previous is None:
                os.environ.pop("PLAZA_LAN_ADDRESS", None)
            else:
                os.environ["PLAZA_LAN_ADDRESS"] = previous

    def test_monitor_never_mounts_web_config(self) -> None:
        """监控仅能看到共享站点文件，工作台仅读合成后的专用文件。"""
        services = yaml.safe_load((self.root / "deploy/compose.yaml").read_text())["services"]
        for name in ("monitor-config", "monitor-gateway", "monitor-device-manager", "web"):
            mounts = services[name]["volumes"]
            config, = [item for item in mounts if item["target"].startswith("/etc/plaza/config")]
            self.assertTrue(config["read_only"])
            self.assertEqual(config["target"], "/etc/plaza/config/plaza.yaml")
            expected = "/generated/web.yaml" if name == "web" else "/config/plaza.yaml"
            self.assertTrue(config["source"].endswith(expected), name)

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
        volumes = {Path(item["source"]).name: item for item in worker["volumes"]}
        self.assertEqual(set(volumes), {"b1-worker.env", "b1-worker.json", "b1-threads"})
        self.assertTrue(all(volumes[name]["read_only"] for name in ("b1-worker.env", "b1-worker.json")))
        web = data["services"]["web"]
        source = "${PLAZA_STATE_ROOT:-/var/lib/nfc-agent-plaza}/b1-threads"
        for service, target in ((web, web["environment"]["SHOP_DATA_DIR"] + "/b1-threads"),
                                (worker, worker["environment"]["B1_THREAD_DIR"])):
            threads, = [mount for mount in service["volumes"] if mount["source"] == source]
            self.assertEqual(threads["target"], target)
            self.assertFalse(threads.get("read_only"))
            self.assertFalse(threads["bind"]["create_host_path"])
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
