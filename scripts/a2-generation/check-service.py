"""裸机连镜非生成验收入口。与容器共用 DNS、TLS、角色和分镜报价检查。"""
import argparse
import os

from lianjing import Client, SetupError, check_host, check_quotes, credentials, local_env


def check_lianjing(path: str) -> None:
    """按兼容顺序装配普通账号及内部模型名，禁止泄露登录响应。"""
    cfg = local_env(path)
    cfg.update({k: v for k, v in os.environ.items() if k.startswith("A2_LIANJING_") and v})
    client = Client(cfg["A2_LIANJING_BASE_URL"])
    client.health()
    client.login(credentials(cfg), "user")
    check_quotes(client, cfg.get("A2_LIANJING_TEXT_MODEL") or "a2-vision",
                 cfg.get("A2_LIANJING_VIDEO_MODEL") or "wan3.0-video")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--env", default=os.getenv("A2_LIANJING_ENV_FILE") or
                        "~/.config/nfc-agent-plaza/lianjing.env")
    parser.add_argument("hosts", nargs="*", help="默认检查百炼 API 域名。可指定一组域名覆盖默认值，勿传入链接或签名参数")
    args = parser.parse_args()
    try:
        for hostname in args.hosts or ["dashscope.aliyuncs.com"]:
            check_host(hostname)
        check_lianjing(args.env)
    except SetupError as exc:
        raise SystemExit(str(exc)) from None
    except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError) as exc:
        raise SystemExit(f"检查失败（{type(exc).__name__}），请核对本机服务、网络和账号配置。") from None
