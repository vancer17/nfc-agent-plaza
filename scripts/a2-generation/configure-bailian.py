"""裸机连镜百炼配置入口。沿用原安装文件，容器由独立入口消费部署器校验后的配置。"""
import argparse
import os

from bailian import configure
from lianjing import Client, Models, SetupError, credentials, local_env


def main() -> None:
    """加载管理员凭据和服务参数，与容器入口共用模型对账流程。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--admin-env", default="~/.config/nfc-agent-plaza/lianjing-admin.env")
    parser.add_argument("--app-env", default=".env.local")
    args = parser.parse_args()
    conf = local_env(args.admin_env)
    app = local_env(args.app_env)
    key = (os.environ.get("ALIBABA_API_KEY") or app.get("ALIBABA_API_KEY", "")).strip()
    if not key:
        raise SetupError("请先在私有环境中配置 ALIBABA_API_KEY。")
    vision = (os.environ.get("A2_DASHSCOPE_VISION_BASE_URL") or app.get("A1_LLM_BASE_URL")
              or "https://dashscope.aliyuncs.com/compatible-mode/v1").rstrip("/")
    video = os.environ.get("A2_DASHSCOPE_VIDEO_BASE_URL", "https://dashscope.aliyuncs.com").rstrip("/")
    admin = Client(conf["A2_LIANJING_BASE_URL"], timeout=30)
    admin.login(credentials(conf), "super_admin")
    configure(admin, Models("a2-vision", "wan3.0-video", "qwen3-vl-plus", "wan3.0-video", vision, video), key)


if __name__ == "__main__":
    try:
        main()
    except SetupError as exc:
        raise SystemExit(str(exc)) from None
    except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError) as exc:
        raise SystemExit(f"连镜配置失败（{type(exc).__name__}），请核对配置和服务版本。") from None
