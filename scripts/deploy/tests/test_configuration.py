"""部署配置边界。使用临时目录、示例站点和合成凭据执行真实 Node 入口，不运行联网预检。"""

import json
import os
import re
import shutil
import stat
import subprocess
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory

import yaml


class ConfigurationTests(unittest.TestCase):
    """验收无副作用预检、首次派发、既有实例恢复和按服务分离的凭据。"""

    def setUp(self) -> None:
        """每个用例独享空目录，子进程不继承现场配置、密钥或 Node 预加载参数。"""
        folder = TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.base = Path(folder.name)
        self.root = Path(__file__).resolve().parents[3]
        self.config = self.base / "plaza.yaml"
        self.config.write_bytes((self.root / "deploy/config/plaza.example.yaml").read_bytes())
        self.b1 = self.base / "b1.yaml"
        self.secrets = self.base / "plaza.env"
        self.output = self.base / "generated"
        self.private = self.base / "private"
        self.credentials = self.private / "credentials.env"
        self.key = "synthetic-private-bailian"
        self.write_secrets(f"ALIBABA_API_KEY={self.key}\n")

    def write_secrets(self, body: str) -> None:
        """按实际挂载文件的格式提供测试输入，单行值不经过 shell。"""
        self.secrets.write_text(body, encoding="utf-8")
        self.secrets.chmod(0o600)

    def write_b1(self, policy: dict) -> None:
        """模拟仅供部署器读取的经营诊断文件。"""
        self.b1.write_text(yaml.safe_dump(policy), encoding="utf-8")
        self.b1.chmod(0o600)

    def configure(self, *flags: str, error: str | None = None, cwd: Path | None = None) -> str:
        """执行离线命令并检查退出码与脱敏诊断，不在断言失败时打印凭据全文。"""
        # 只有注入离线目录替身才允许演练联机路径，禁止发送测试凭据。
        preload = ["--import", str(self.base / "catalog.mjs")] if "--online" in flags else []
        result = subprocess.run(
            ["node", *preload, str(self.root / "scripts/deploy/configure.mts"), *flags],
            cwd=cwd or self.root,
            env={
                "PATH": os.environ["PATH"],
                "HOME": str(self.base),
                "PLAZA_CONFIG_FILE": str(self.config),
                "PLAZA_SECRET_ENV_FILE": str(self.secrets),
                "PLAZA_GENERATED": str(self.output),
                "PLAZA_PRIVATE_STATE": str(self.private),
            },
            timeout=15,
            capture_output=True,
            text=True,
            encoding="utf-8",
        )
        logs = result.stdout + result.stderr
        self.assertFalse("synthetic-private" in logs or re.search(r"[0-9a-fA-F]{48}", logs), "命令输出泄露了凭据")
        if error is None:
            self.assertEqual(result.returncode, 0, result.stderr)
        else:
            self.assertEqual(result.returncode, 1)
            self.assertIn(error, result.stderr)
        return logs

    def read_env(self, path: Path) -> dict[str, str]:
        """按原始单行格式读取实际产物，重复字段不能被字典静默覆盖。"""
        lines = path.read_text(encoding="utf-8").splitlines()
        values = dict(line.split("=", 1) for line in lines)
        self.assertEqual(len(lines), len(values))
        return values

    def assert_no_outputs(self) -> None:
        """拒绝配置或执行预检时，不能留下内部密钥或部分服务配置。"""
        self.assertFalse(self.private.exists())
        self.assertFalse(self.output.exists())

    def test_check_and_repeat_preserve_existing_state(self) -> None:
        """预检不落盘，首次渲染后复跑不轮换密钥、不替换未变更的挂载文件。"""
        self.configure("--check")
        self.assert_no_outputs()
        self.configure()
        self.assertEqual({p.name for p in self.output.iterdir()}, {
            "web.env", "web.yaml", "postgres.env", "lianjing-server.env", "lianjing-init.env",
            "lianjing-check.env", "lianjing.json",
        })
        for directory in (self.output, self.private):
            self.assertEqual(stat.S_IMODE(directory.stat().st_mode), 0o700)
        files = [self.credentials, *self.output.iterdir()]
        for path in files:
            self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path.name)
        original = {path: (path.stat().st_ino, path.read_bytes()) for path in files}
        (self.output / "web.env").chmod(0o644)
        for flags in ((), ("--check", "--existing"), ("--existing",)):
            self.configure(*flags)
            for path, (inode, body) in original.items():
                self.assertEqual(stat.S_IMODE(path.stat().st_mode), 0o600, path.name)
                self.assertEqual(path.stat().st_ino, inode, path.name)
                self.assertTrue(path.read_bytes() == body, path.name)
        self.write_secrets("ALIBABA_API_KEY=synthetic-private-rotated\n")
        self.configure("--existing")
        for path, (_, body) in original.items():
            if path.name in {"web.env", "lianjing-init.env"}:
                self.assertTrue(self.read_env(path)["ALIBABA_API_KEY"] == "synthetic-private-rotated")
            else:
                self.assertTrue(path.read_bytes() == body, path.name)

    def test_credentials_reach_only_their_consumers(self) -> None:
        """核验数据库、工作台、连镜初始化和普通账号检查分别收到的字段与凭据。"""
        marker = self.base / "shell-was-executed"
        token = f"synthetic-private-token=$(touch {marker})#literal"
        self.write_secrets(f"ALIBABA_API_KEY={self.key}\nB1_TENCENT_MAP_KEY={token}\n")
        self.configure()
        self.assertFalse(marker.exists())
        stored = self.read_env(self.credentials)
        self.assertEqual(len(set(stored.values())), 7)
        self.assertTrue(all(re.fullmatch(r"[0-9a-f]{64}", value) for value in stored.values()))
        app = self.read_env(self.output / "lianjing-check.env")
        self.assertEqual(set(app), {"A2_LIANJING_USERNAME", "A2_LIANJING_PASSWORD"})
        self.assertTrue(app["A2_LIANJING_USERNAME"])
        self.assertTrue(app["A2_LIANJING_PASSWORD"] == stored["A2_LIANJING_PASSWORD"])
        web = self.read_env(self.output / "web.env")
        self.assertTrue(web == {**app, "ALIBABA_API_KEY": self.key, "B1_TENCENT_MAP_KEY": token})
        init = self.read_env(self.output / "lianjing-init.env")
        admin = init.pop("A2_LIANJING_ADMIN_USERNAME")
        self.assertTrue(admin and admin != app["A2_LIANJING_USERNAME"])
        self.assertTrue(init == {
            **app, "ALIBABA_API_KEY": self.key, "APP_BOOTSTRAP_SECRET": stored["APP_BOOTSTRAP_SECRET"],
            "A2_LIANJING_ADMIN_PASSWORD": stored["A2_LIANJING_ADMIN_PASSWORD"],
        })
        database = self.read_env(self.output / "postgres.env")
        self.assertTrue(database == {key: stored[key] for key in ("POSTGRES_PASSWORD", "LIANJING_DB_PASSWORD")})
        server = self.read_env(self.output / "lianjing-server.env")
        dsn = server.pop("APP_DATABASE_DSN")
        self.assertTrue("password=" + database["LIANJING_DB_PASSWORD"] in dsn.split())
        self.assertFalse(database["POSTGRES_PASSWORD"] in dsn)
        self.assertTrue(server == {key: stored[key] for key in ("APP_BOOTSTRAP_SECRET", "APP_JWT_SECRET", "APP_AI_SECRET_KEY")})
        models = (self.output / "lianjing.json").read_text(encoding="utf-8")
        self.assertTrue(json.loads(models)["videoModel"])
        self.assertFalse(any(value in models for value in (*stored.values(), self.key, token)))

    def test_execution_credentials_and_disable(self) -> None:
        """启用前检查独立凭据与受信端点，关闭后工作台和旧派生文件均不再留有调度授权。"""
        original = self.config.read_bytes()
        execution = {"baseUrl": "https://example.org/v1", "model": "probe"}
        self.write_b1({"b1": {"execution": execution, "remePort": 2380}, "ai": {"b1": {"model": "report"}}})
        self.configure("--check", error="profile")
        self.configure("--check", "--b1", error="B1_WORKER_TOKEN")
        token = "d" * 64
        base = f"ALIBABA_API_KEY={self.key}\nB1_WORKER_TOKEN={token}\nB1_BAIDU_SERVER_AK=synthetic-private-map\n"
        self.write_secrets(base)
        self.configure("--b1", error="B1_RESPONSES_API_KEY")
        self.write_secrets(base + f"B1_RESPONSES_API_KEY={token}\n")
        self.configure("--b1", error="独立生成")
        self.write_secrets(base + f"B1_RESPONSES_API_KEY={self.key}\n")
        self.configure("--b1", error="百炼地址")
        self.write_secrets(base + "B1_RESPONSES_API_KEY=synthetic-private-execution\n")
        self.configure("--check", "--b1")
        self.assert_no_outputs()
        self.configure("--b1")
        worker = self.output / "b1-worker.env"
        settings = self.output / "b1-worker.json"
        self.assertEqual(stat.S_IMODE(worker.stat().st_mode), 0o600)
        self.assertEqual(json.loads(settings.read_bytes()), {**execution, "concurrency": 2})
        snapshot = self.output / "web.yaml"
        rendered = yaml.safe_load(snapshot.read_bytes())
        self.assertEqual(rendered["b1"]["execution"], json.loads(settings.read_bytes()))
        self.assertEqual(rendered["b1"]["remePort"], 2380)
        self.assertEqual(rendered["ai"]["b1"], {"model": "report"})
        self.assertEqual(rendered["ai"]["b1Vision"], yaml.safe_load(original)["ai"]["b1Vision"])
        self.assertEqual(self.config.read_bytes(), original)
        self.assertTrue(self.read_env(worker) == {
            "B1_WORKER_TOKEN": token, "B1_RESPONSES_API_KEY": "synthetic-private-execution",
        })
        web = self.read_env(self.output / "web.env")
        self.assertNotIn("B1_RESPONSES_API_KEY", web)
        self.assertTrue(web["B1_BAIDU_SERVER_AK"] == "synthetic-private-map")
        self.assertNotIn("B1_BAIDU_MAP_AK", web)
        self.assertTrue(web["B1_WORKER_TOKEN"] == token)
        self.b1.unlink()
        self.configure("--b1", error="profile")
        self.configure()
        self.assertEqual(worker.read_bytes(), b"")
        self.assertEqual(json.loads(settings.read_bytes()), {})
        self.assertEqual(yaml.safe_load(snapshot.read_bytes())["b1"], {})
        self.assertEqual(yaml.safe_load(snapshot.read_bytes())["ai"]["b1"], {})
        self.assertNotIn("B1_WORKER_TOKEN", self.read_env(self.output / "web.env"))

    def test_invalid_execution_policy(self) -> None:
        """非法模型根地址、越界并发和旧配置均在生成凭据前拒绝。"""
        valid = {"baseUrl": "https://example.org/v1", "model": "test"}
        for change in ({"baseUrl": "http://example.org/v1"}, {"model": " "}, {"concurrency": 5}, {"token": "bad"}):
            self.write_b1({"b1": {"execution": {**valid, **change}}})
            self.configure("--b1", error="b1.execution")
        self.write_b1({"b1": {"hostUrl": "http://127.0.0.1"}})
        self.configure(error="b1")
        self.assert_no_outputs()

    def test_b1_cannot_override_site(self) -> None:
        """禁止跨业务覆盖、共享文件混入执行配置和读取不安全的独立文件。"""
        for foreign in ({"monitor": {"gateway": {"rtspPort": 12345}}}, {"security": {}},
                        {"ai": {"a1": {}}}, {"ai": {"b1Vision": {"model": "other"}}}):
            with self.subTest(keys=list(foreign)):
                self.write_b1(foreign)
                self.configure(error="部署配置失败")
        self.write_b1({"b1": {"remePort": 2379}})
        self.b1.chmod(0o644)
        self.configure(error="0600")
        self.b1.unlink()
        self.b1.symlink_to(self.config)
        self.configure(error="0600")
        self.b1.unlink()
        site = yaml.safe_load(self.config.read_bytes())
        site["b1"] = {"execution": {"baseUrl": "https://example.org/v1", "model": "probe"}}
        self.config.write_text(yaml.safe_dump(site))
        self.configure("--b1", error="b1.yaml")
        self.assert_no_outputs()

    def test_existing_requires_original_private_credentials(self) -> None:
        """已有库不允许新建内部口令，损坏或权限过宽的旧凭据也不能自动修复或覆盖。"""
        for flags in (("--check", "--existing"), ("--existing",)):
            self.configure(*flags, error="credentials.env")
            self.assert_no_outputs()
        self.configure()
        original = self.credentials.read_bytes()
        self.credentials.chmod(0o640)
        self.configure("--existing", error="私密文件")
        self.credentials.chmod(0o600)
        self.assertTrue(self.credentials.read_bytes() == original)
        damaged = b"".join(line for line in original.splitlines(keepends=True) if not line.startswith(b"POSTGRES_PASSWORD="))
        self.credentials.write_bytes(damaged)
        self.configure("--check", "--existing", error="POSTGRES_PASSWORD")
        self.configure("--existing", error="POSTGRES_PASSWORD")
        self.assertTrue(self.credentials.read_bytes() == damaged)

    def test_legacy_passwords_are_preserved_only_for_lianjing_accounts(self) -> None:
        """迁移保留原生账号的 48 位口令，数据库、JWT 和内部加密密钥仍须完整。"""
        self.configure()
        stored = self.read_env(self.credentials)
        regular, admin = "A2_LIANJING_PASSWORD", "A2_LIANJING_ADMIN_PASSWORD"
        stored[regular], stored[admin] = "b" * 48, "a" * 48
        original = "".join(f"{name}={value}\n" for name, value in stored.items())
        self.credentials.write_text(original, encoding="utf-8")
        self.configure("--check", "--existing")
        self.configure("--existing")
        self.assertTrue(self.credentials.read_text(encoding="utf-8") == original)
        for filename in ("web.env", "lianjing-init.env", "lianjing-check.env"):
            self.assertTrue(self.read_env(self.output / filename)[regular] == stored[regular])
        self.assertTrue(self.read_env(self.output / "lianjing-init.env")[admin] == stored[admin])
        for name, value in stored.items():
            with self.subTest(field=name):
                invalid = "g" * 48 if name in {regular, admin} else value[:48]
                self.credentials.write_text(original.replace(value, invalid), encoding="utf-8")
                self.configure("--check", "--existing", error=name)

    def test_missing_required_generation_configuration(self) -> None:
        """缺少 A1 密钥、空值、模板以及不完整的 A2 模型配置均应在渲染前失败。"""
        for value in (None, "", "  ", "replace-me", "${ALIBABA_API_KEY}"):
            with self.subTest(value=value):
                self.write_secrets("" if value is None else f"ALIBABA_API_KEY={value}\n")
                self.configure("--check", error="ALIBABA_API_KEY")
                self.assert_no_outputs()
        self.write_secrets(f"ALIBABA_API_KEY={self.key}\n")
        config = yaml.safe_load(self.config.read_text(encoding="utf-8"))
        generation = config["ai"].pop("a2Generation")
        self.config.write_text(json.dumps(config), encoding="utf-8")
        self.configure("--check", error="ai.a2Generation")
        generation.pop("visionModel")
        config["ai"]["a2Generation"] = generation
        self.config.write_text(json.dumps(config), encoding="utf-8")
        self.configure(error="ai.a2Generation.visionModel")
        self.assert_no_outputs()

    def test_secret_file_rejects_duplicate_untrusted_and_public_fields(self) -> None:
        """检查授权字段、重复项、权限及符号链接，失败时不输出错误行的值。"""
        first = f"ALIBABA_API_KEY={self.key}\n"
        for field in ("ALIBABA_API_KEY", "APP_JWT_SECRET", "A2_LIANJING_PASSWORD", "NODE_OPTIONS"):
            with self.subTest(field=field):
                self.write_secrets(first + field + "=synthetic-private-injected\n")
                self.configure("--check", error="第 2 行")
                self.assert_no_outputs()
        self.write_secrets(first)
        self.secrets.chmod(0o604)
        self.configure(error="私密文件")
        self.secrets.chmod(0o600)
        target = self.secrets.rename(self.base / "plain.env")
        self.secrets.symlink_to(target)
        self.configure("--check", error="私密文件")
        self.assert_no_outputs()

    def test_duplicate_yaml_or_linked_output_is_rejected(self) -> None:
        """拒绝重复 YAML 键，并确保旧挂载文件被替换成链接时不能改写其他文件。"""
        original = self.config.read_text(encoding="utf-8")
        self.config.write_text(original + "\nai: {a1: synthetic-private-duplicate}\n", encoding="utf-8")
        self.configure("--check", error="部署配置失败")
        self.assert_no_outputs()
        self.config.write_text(original, encoding="utf-8")
        self.configure()
        web = self.output / "web.env"
        target = web.rename(self.base / "unrelated.env")
        target.chmod(0o640)
        original_body = target.read_bytes()
        for link in ("symbolic", "hard"):
            with self.subTest(link=link):
                if link == "symbolic":
                    web.symlink_to(target)
                else:
                    web.hardlink_to(target)
                self.configure("--existing", error="部署配置失败")
                self.assertEqual(stat.S_IMODE(target.stat().st_mode), 0o640)
                self.assertTrue(original_body == target.read_bytes())
                web.unlink()

    def test_shared_key_never_goes_to_untrusted_endpoints(self) -> None:
        """逐个覆盖复用百炼凭据的端点，跨域、降级、错路径和带参数的地址均不能通过。"""
        for service, field, url in (
            ("a1", "baseUrl", "https://dashscope.aliyuncs.com.invalid/compatible-mode/v1"),
            ("a2Edit", "baseUrl", "http://dashscope.aliyuncs.com/compatible-mode/v1"),
            ("a2Generation", "visionBaseUrl", "https://dashscope.aliyuncs.com:8443/compatible-mode/v1"),
            ("a2Generation", "videoBaseUrl", "https://dashscope.aliyuncs.com/compatible-mode/v1"),
            ("b1Vision", "baseUrl", "https://dashscope.aliyuncs.com/compatible-mode/v1?synthetic-private=1"),
            ("b2", "baseUrl", "https://synthetic-private@dashscope.aliyuncs.com/compatible-mode/v1"),
        ):
            with self.subTest(service=service, field=field):
                config = yaml.safe_load((self.root / "deploy/config/plaza.example.yaml").read_text(encoding="utf-8"))
                config["ai"][service][field] = url
                self.config.write_text(json.dumps(config), encoding="utf-8")
                self.configure("--check", error="百炼地址")
                self.assert_no_outputs()

    def test_separate_provider_requires_a_distinct_key(self) -> None:
        """仅独立授权可以使用其他供应商端点，重复填写或留空不得投递共享密钥。"""
        example = self.config.read_text(encoding="utf-8")
        for service, field in (("b1Vision", "B1_VISION_API_KEY"), ("b2", "B2_LLM_API_KEY")):
            with self.subTest(service=service):
                config = yaml.safe_load(example)
                config["ai"][service]["baseUrl"] = "https://provider.invalid/v1"
                self.config.write_text(json.dumps(config), encoding="utf-8")
                for value in ("   ", f" {self.key} "):
                    self.write_secrets(f"ALIBABA_API_KEY={self.key}\n{field}={value}\n")
                    self.configure("--check", error="百炼地址")
                self.write_secrets(f"ALIBABA_API_KEY={self.key}\n{field}=synthetic-private-different\n")
                self.configure("--check")
                self.assert_no_outputs()

    def test_b2_incomplete_instructions(self) -> None:
        """替换临时镜像中的真实文件，逐项验证指令缺失或空白都不能部署或生成配置。"""
        image = self.base / "image"
        a1 = Path("src/server/a1/review-writing")
        b2 = Path("src/server/b2/review-reply")
        shutil.copytree(self.root / a1, image / a1)
        shutil.copytree(self.root / b2, image / b2)
        self.configure("--check", cwd=image)
        for guide in ("SKILL.md", "reference/boundaries.md", "reference/factual-review.md"):
            with self.subTest(guide=guide):
                file = image / b2 / guide
                file.unlink()
                self.configure("--check", cwd=image, error="无法读取 B2")
                file.write_text("  \n", encoding="utf-8")
                self.configure(cwd=image, error="B2 评价回复指引为空")
                shutil.copyfile(self.root / b2 / guide, file)
                self.assert_no_outputs()

    def test_b2_model_catalog(self) -> None:
        """共享连接只查一次，独立百炼密钥单独核验，其他端点不擅自发起目录请求。"""
        (self.base / "catalog.mjs").write_text("""
/** 离线目录只接受一次共享凭据请求，绝不访问实际供应商。 */
let shared = false;
/**
 * @param {string} url 目录地址
 * @param {RequestInit} options 校验是否禁止重定向和使用了对应的合成凭据
 * @returns {Promise<Response>} 与调用方授权相符的模型列表
 */
globalThis.fetch = async function catalog(url, options) {
  if (url !== "https://dashscope.aliyuncs.com/compatible-mode/v1/models" || options.redirect !== "error") {
    throw new Error("未授权目录请求");
  }
  const key = new Headers(options.headers).get("authorization");
  if (key === "Bearer synthetic-private-bailian" && !shared) {
    shared = true;
    return Response.json({data: [{id: "qwen-plus"}]});
  }
  if (key === "Bearer synthetic-private-b2") return Response.json({data: [{id: "review-model"}]});
  throw new Error("目录凭据不符");
};
""", encoding="utf-8")
        config = yaml.safe_load(self.config.read_text(encoding="utf-8"))
        self.assertIn("B2 已通过鉴权", self.configure("--check", "--online"))
        config["ai"]["b2"]["model"] = "review-model"
        self.config.write_text(json.dumps(config), encoding="utf-8")
        self.configure("--check", "--online", error="未找到 B2 模型")
        self.write_secrets(f"ALIBABA_API_KEY={self.key}\nB2_LLM_API_KEY=your-key\n")
        self.configure("--check", error="未配置有效的 B2_LLM_API_KEY")
        self.write_secrets(f"ALIBABA_API_KEY={self.key}\nB2_LLM_API_KEY=synthetic-private-b2\n")
        self.assertIn("B2 已通过鉴权", self.configure("--check", "--online"))
        config["ai"]["b2"]["baseUrl"] = "https://provider.invalid/v1"
        self.config.write_text(json.dumps(config), encoding="utf-8")
        self.assertIn("未查询模型目录", self.configure("--check", "--online"))
        config["ai"]["b2"]["baseUrl"] += "?token=synthetic-private"
        self.config.write_text(json.dumps(config), encoding="utf-8")
        self.configure("--check", error="B2 服务地址")
        self.assert_no_outputs()
