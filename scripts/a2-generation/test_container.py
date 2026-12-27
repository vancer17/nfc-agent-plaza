"""离线验证连镜镜像的挂载边界、部署对账条件和普通账号检查。不会创建项目或访问供应商。"""
from pathlib import Path
import secrets
from tempfile import TemporaryDirectory
from unittest import TestCase
from unittest.mock import Mock

from bailian import VIDEO_PLUGIN, VIDEO_VERSION, configure, definitions
from container import APP_FIELDS, read_secrets
from lianjing import Client, Models, SetupError, check_quotes


class DeploymentTests(TestCase):
    """凭据只能按服务白名单读取，错误不应携带原始值。"""

    def test_private_env_is_data(self) -> None:
        """文件内的等号、注释符和命令替换字样全部作为普通数据。"""
        with TemporaryDirectory() as folder:
            file = Path(folder) / "check.env"
            password = secrets.token_hex(16) + "$(echo X)=#"
            valid = "# generated\nA2_LIANJING_USERNAME=app\nA2_LIANJING_PASSWORD=" + password + "\n"
            file.write_text(valid)
            file.chmod(0o600)
            self.assertEqual(read_secrets(file, APP_FIELDS)["A2_LIANJING_PASSWORD"], password)
            for extra in ("APP_JWT_SECRET=x\n", "A2_LIANJING_USERNAME=again\n", "INVALID\n"):
                file.write_text(valid + extra)
                with self.assertRaises(SetupError) as caught:
                    read_secrets(file, APP_FIELDS)
                self.assertNotIn(password, str(caught.exception))
            file.write_text(valid)
            file.chmod(0o644)
            with self.assertRaises(SetupError):
                read_secrets(file, APP_FIELDS)

    def test_reject_forwarding(self) -> None:
        """在网络请求前拒绝非回环地址、URL 凭据及错误路由。"""
        for host in ("example.org:38180/api/v1", "user@127.0.0.1:38180/api/v1",
                     "127.0.0.1:38180/other", "127.0.0.1:38180/api/v1?arg=1"):
            with self.assertRaises(SetupError):
                Client("http://" + host)

    def test_wrong_role_is_not_registered(self) -> None:
        """已有账号不符合约定角色时只尝试登录一次，不能自动创建替代身份。"""
        app = Client("http://127.0.0.1:38180/api/v1")
        app.call = Mock(return_value={"role": "super_admin", "token": secrets.token_hex(16)})
        with self.assertRaises(SetupError):
            app.login({}, "user")
        app.call.assert_called_once_with("POST", "/auth/login", {})
        self.assertFalse(app.token)

    def test_insufficient_credits_or_wrong_quote(self) -> None:
        """即使进程存活，也不能接受空余额或无图时仍收取图片分析积分的版本。"""
        for balance, first in ((0, 0), (1, 0), (100, 1)):
            client = Mock(spec=Client)
            client.call.side_effect = [
                {"visit_text": True, "project_idempotency": True},
                [{"kind": "agent", "key": "text", "capabilities": {"vision": True}},
                 {"kind": "video", "key": "video", "capabilities": {"ops": ["omni", "t2v"]}}],
                {"available": balance},
                {"steps": [{"credits": first}], "credits": 2},
            ]
            with self.assertRaises(SetupError):
                check_quotes(client, "text", "video")

    def test_quote_fallback_does_not_hide_missing_model(self) -> None:
        """报价成功不能代替别名核对，缺少目标视频模型时不得继续调用估价接口。"""
        client = Mock(spec=Client)
        client.call.side_effect = [
            {"visit_text": True, "project_idempotency": True},
            [{"kind": "agent", "key": "text", "capabilities": {"vision": True}},
             {"kind": "video", "key": "other", "capabilities": {"ops": ["omni", "t2v"]}}],
        ]
        with self.assertRaisesRegex(SetupError, "视频模型"):
            check_quotes(client, "text", "video")

    def test_reconcile_unchanged(self) -> None:
        """已启用的相同映射不再提交模型版本或覆盖渠道；密钥由连镜端做只写对账。"""
        models = Models("text", "video", "vision-model", "video-model",
                        "https://example.org/compatible-mode/v1", "https://example.org")
        client = Mock(spec=Client)
        channels = [
            {"key": "a2-bailian-vision", "name": "A2 百炼视觉", "base_url": "https://example.org/compatible-mode"},
            {"key": "a2-bailian-video", "name": "A2 百炼视频", "base_url": "https://example.org"},
        ]
        for channel in channels:
            channel.update(enabled=True, rate_limit={"rps": 3, "max_concurrency": 4, "max_running": 0})
        client.call.side_effect = [
            {"source": "builtin", "enabled": True, "versions": [{"version": VIDEO_VERSION}]},
            channels, channels[0], None, channels[1], None,
            [{"key": "text"}, {"key": "video"}],
            *({"enabled": True, "body": body} for body in definitions(models)),
        ]
        configure(client, models, secrets.token_hex(32))
        writes = [call.args[1] for call in client.call.call_args_list if call.args[0] != "GET"]
        self.assertEqual(writes, ["/admin/ai/channels/" + item["key"] + "/secret" for item in channels])
        self.assertEqual(client.call.call_args_list[0].args[1], "/admin/ai/plugins/" + VIDEO_PLUGIN)
