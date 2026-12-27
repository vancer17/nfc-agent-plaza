"""连镜发布镜像入口。服务、首次初始化及核验任务分开挂载授权材料，不读取开发机环境文件。"""
import argparse
import json
import os
from pathlib import Path
import re
import socket
import stat
import subprocess
import tempfile
from urllib.parse import urlsplit

from bailian import configure
from lianjing import Client, Models, SetupError, check_host, check_quotes, credentials

# 镜像中的程序和只读服务配置。
SERVER = ("/app/server", "-c", "/app/configs/config.yaml")
# 镜像内服务与 Compose 暴露到本机的 HTTP 端口一致。
PORT = 38180
# 仅服务端需要连接数据库及解密密钥。
SERVER_FIELDS = {"APP_DATABASE_DSN", "APP_JWT_SECRET", "APP_AI_SECRET_KEY", "APP_BOOTSTRAP_SECRET"}
# 业务检查仅使用普通账号。
APP_FIELDS = {"A2_LIANJING_USERNAME", "A2_LIANJING_PASSWORD"}
# 初始化作业独占管理权限，不持有数据库访问凭据。
INIT_FIELDS = APP_FIELDS | {"APP_BOOTSTRAP_SECRET", "A2_LIANJING_ADMIN_USERNAME",
                            "A2_LIANJING_ADMIN_PASSWORD", "ALIBABA_API_KEY"}


def read_secrets(path: Path, allowed: set[str]) -> dict[str, str]:
    """解析部署器生成的逐行键值对，保留值内的等号、美元符号等字符，不解释 Shell 语法。"""
    result = {}
    with path.open(encoding="utf-8") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid()
                or info.st_mode & 0o077 or info.st_size > 65536):
            raise SetupError(f"{path.name} 必须为当前服务用户专有的小型文件。")
        for line in stream:
            if not line.strip() or line.startswith("#"):
                continue
            name, delim, value = line.rstrip("\r\n").partition("=")
            if not delim or name not in allowed or name in result or "\0" in value:
                raise SetupError(f"{path.name} 存在未知、无效或重复字段。")
            if not value.strip() or value.strip().lower() in {"changeme", "replace_me", "your_api_key"}:
                raise SetupError(f"{path.name} 缺少有效的 {name}。")
            result[name] = value
    missing = allowed.difference(result)
    if missing:
        raise SetupError(f"{path.name} 缺少 {', '.join(sorted(missing))}。")
    return result


def server() -> None:
    """启动前用上游命令完成项目和 River 迁移；禁止未完成幂等建单迁移的实例接收请求。"""
    secrets = read_secrets(Path("/run/secrets/lianjing-server.env"), SERVER_FIELDS)
    if any(len(secrets[name]) < 32 for name in SERVER_FIELDS - {"APP_DATABASE_DSN"}):
        raise SetupError("连镜服务端密钥长度不足，请核对原始挂载。")
    assets = Path("/var/lib/lianjing/assets")
    assets.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryFile(dir=assets) as test:
        test.write(b"ok")
        test.flush()
    runtime = dict(os.environ, **secrets, APP_SERVER_HOST="0.0.0.0", APP_SERVER_PORT=str(PORT),
                   APP_SERVER_MODE="release", APP_AI_ALLOW_FAKE_IP="false", APP_REDIS_ENABLED="false",
                   APP_STORAGE_LOCAL_DIR=str(assets), APP_UPDATE_CHECK_ENABLED="false",
                   APP_LOG_PAYLOAD_ENABLED="false", APP_LOG_LEVEL="info", APP_LOG_FORMAT="json",
                   APP_DATABASE_LOG_LEVEL="silent", APP_DATABASE_AUTO_MIGRATE="false")
    proc = subprocess.run([*SERVER, "migrate", "up"], timeout=930, env=runtime,
                          stdout=subprocess.PIPE, stderr=subprocess.STDOUT, check=False)
    # 迁移错误可能带连接字符串。仅输出缺失版本，不转储子进程原始输出。
    if proc.returncode:
        raise SetupError("连镜数据库迁移失败，请核对数据库连接、备份及版本。")
    for name in ("0094_marketing_project_idempotency.sql", "0095_marketing_project_key.notx.sql"):
        if not re.search(r"(?m)^" + re.escape(name) + r"\s+已执行\s", proc.stdout.decode(errors="replace")):
            raise SetupError(f"连镜未验证迁移 {name}。")
    print("连镜数据库迁移及素材目录检查成功，启动服务。", flush=True)
    os.execve(SERVER[0], SERVER, runtime)


def run_job(mode: str, config: Path, env_file: Path) -> None:
    """装配部署器解析后的映射。空库注册与初始积分由连镜端单个原子事务完成。"""
    settings = json.loads(config.read_text(encoding="utf-8"))
    base = settings["baseUrl"]
    models = Models(settings["textAlias"], settings["videoAlias"], settings["visionModel"],
                    settings["videoModel"], settings["visionBaseUrl"].rstrip("/"),
                    settings["videoBaseUrl"].rstrip("/"))
    values = read_secrets(env_file, INIT_FIELDS if mode == "init" else APP_FIELDS)
    app = Client(base)
    app.health()
    if mode == "init":
        admin = Client(base, timeout=30)
        admin.call("POST", "/auth/plaza-init",
                   {"admin": credentials(values, True), "app": credentials(values)},
                   bootstrap=values["APP_BOOTSTRAP_SECRET"])
        admin.login(credentials(values, True), "super_admin")
        app.login(credentials(values), "user")
        configure(admin, models, values["ALIBABA_API_KEY"])
    else:
        app.login(credentials(values), "user")
    check_quotes(app, models.text_alias, models.video_alias)
    if mode == "check":
        for name in sorted({urlsplit(url).hostname for url in (models.vision_url, models.video_url)}):
            check_host(name)
    print("连镜业务依赖通过，未执行付费生成。")


def main() -> None:
    """按镜像命令选择最小权限的启动方式。主机网络命名空间内同端口只允许一个初始化作业。"""
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=("server", "health", "init", "check"))
    mode = parser.parse_args().command
    os.umask(0o077)
    if mode == "server":
        server()
    elif mode == "health":
        Client(f"http://127.0.0.1:{PORT}/api/v1", timeout=2).health()
    else:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as lock:
            if mode == "init":
                try:
                    lock.bind(f"\0plaza-lianjing-init-{PORT}")
                except OSError:
                    raise SetupError("无法取得连镜初始化锁，请确认同机没有并行作业。") from None
            run_job(mode, Path("/etc/plaza/lianjing.json"), Path(f"/run/secrets/lianjing-{mode}.env"))


if __name__ == "__main__":
    try:
        main()
    except SetupError as exc:
        raise SystemExit(str(exc)) from None
    except (OSError, subprocess.TimeoutExpired, ValueError, KeyError, TypeError, IndexError, AttributeError) as exc:
        raise SystemExit(f"连镜启动或检查异常（{type(exc).__name__}），请核对配置文件、服务版本及挂载权限。") from None
