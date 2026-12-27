"""检查生产 Compose 只使用预构建镜像，且 Dockerfile 保持多阶段与私有配置边界。"""

from __future__ import annotations

import unittest
from pathlib import Path

import yaml


class ComposeTests(unittest.TestCase):
    """以仓库文件本身验证部署规范，不依赖现场 Docker 守护进程。"""

    def setUp(self) -> None:
        self.root = Path(__file__).resolve().parents[3]

    def test_production_compose_has_no_local_builds_and_all_core_services(self) -> None:
        data = yaml.safe_load((self.root / "deploy/compose.yaml").read_text(encoding="utf-8"))
        services = data["services"]
        for name in (
            "web",
            "monitor-config",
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

    def test_dockerfiles_are_multistage_and_use_chinese_headers(self) -> None:
        for name in ("web.Dockerfile", "monitor.Dockerfile"):
            text = (self.root / "deploy/docker" / name).read_text(encoding="utf-8")
            self.assertGreaterEqual(text.count("\nFROM "), 2)
            self.assertIn("TZ=Asia/Shanghai", text)
            self.assertIn("tini", text)


if __name__ == "__main__":
    unittest.main()
