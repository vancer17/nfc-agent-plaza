"""为本机连镜配置 A2 使用的百炼模型。密钥只在内存中传递到本地管理 API。"""
import argparse
import json
import os
from pathlib import Path
from http.client import HTTPConnection
from urllib.parse import urlsplit


def env_file(path):
    result = {}
    for line in Path(path).expanduser().read_text().splitlines():
        if line.strip() and not line.startswith("#") and "=" in line:
            key, value = line.split("=", 1)
            result[key] = value.strip().strip("\"'")
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--admin-env", default="~/.config/nfc-agent-plaza/lianjing-admin.env")
    parser.add_argument("--app-env", default=".env.local")
    args = parser.parse_args()
    conf = env_file(args.admin_env)
    app = env_file(args.app_env)
    token = None
    base = urlsplit(conf["A2_LIANJING_BASE_URL"])
    if (base.scheme != "http" or base.hostname not in ("127.0.0.1", "::1", "localhost")
            or not base.port or base.path.rstrip("/") != "/api/v1"
            or base.username is not None or base.query or base.fragment):
        raise SystemExit("管理 API 应使用本机 HTTP 回环地址、端口和 /api/v1 路径。")
    key = (os.environ.get("ALIBABA_API_KEY") or app.get("ALIBABA_API_KEY", "")).strip()
    if not key:
        raise SystemExit("请先在私有环境中配置 ALIBABA_API_KEY。")

    def call(method: str, path: str, body: dict | None = None):
        """直连本机管理接口，禁止代理和重定向转发凭据。"""
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        conn = HTTPConnection(base.hostname, base.port, timeout=30)
        try:
            data = None if body is None else json.dumps(body).encode()
            conn.request(method, "/api/v1" + path, data, headers)
            response = conn.getresponse()
            if not 200 <= response.status < 300:
                raise RuntimeError(f"连镜 {method} {path} 返回 HTTP {response.status}")
            reply = json.load(response)
            if reply.get("code", 0):
                raise RuntimeError(f"连镜 {method} {path} 配置失败，请检查管理账号和模型配置。")
            return reply.get("data")
        finally:
            conn.close()

    token = call("POST", "/auth/login", {"username": conf["A2_LIANJING_USERNAME"],
                                         "password": conf["A2_LIANJING_PASSWORD"]})["token"]
    prefix = "/admin/ai/"
    text_base = (os.environ.get("A2_DASHSCOPE_VISION_BASE_URL") or app.get("A1_LLM_BASE_URL")
                 or "https://dashscope.aliyuncs.com/compatible-mode/v1").rstrip("/")
    video_base = os.environ.get("A2_DASHSCOPE_VIDEO_BASE_URL", "https://dashscope.aliyuncs.com").rstrip("/")
    channels = {obj["key"] for obj in call("GET", prefix + "channels/options")}
    for channel, title, url in [("a2-bailian-vision", "A2 百炼视觉", text_base.removesuffix("/v1")),
                                ("a2-bailian-video", "A2 百炼视频", video_base)]:
        payload = {"key": channel, "name": title, "base_url": url, "rate_limit": {"rps": 3, "max_concurrency": 4}}
        if channel not in channels:
            call("POST", prefix + "channels", payload)
        else:
            call("PUT", prefix + "channels/" + channel,
                 {"base_url": url, "name": title, "rate_limit": payload["rate_limit"], "enabled": True})
        call("PUT", prefix + "channels/" + channel + "/secret", {"value": key})

    common = {"sort": 10, "vendor": "alibaba", "enabled": False}
    vision = dict(common, key="a2-vision", label="到店分镜导演", kind="agent",
                  channels=[{"channel": "a2-bailian-vision", "upstream_model": "qwen3-vl-plus", "api_format": "openai"}],
                  capabilities={"vision": True, "context": {"window": 128000, "output": 8192},
                                "prompt": {"max_length": 20000}},
                  pricing={"billing": "token", "token": {"in": 1, "out": 1}})
    def choice(label, choices, default):
        return {"label": label, "type": "enum", "open": True, "options": choices, "default": default}
    video = dict(common, key="wan3.0-video", label="万相 3.0 文生视频与多图参考", kind="video",
                 channels=[{"channel": "a2-bailian-video", "upstream_model": "wan3.0-video",
                            "protocol": {"plugin": "alibaba-video", "version": "1.1.1",
                                         "settings": {"as": "dataUrl"}}}],
                 capabilities={"ops": ["omni", "t2v"], "prompt": {"max_length": 20000},
                               "refs": {"image": {"on": True, "max": 10, "max_mb": 20}},
                               "params": {"resolution": choice("分辨率", ["480P", "720P", "1080P"], "720P"),
                                          "aspect_ratio": choice("画幅", ["9:16", "16:9", "1:1"], "9:16"),
                                          "duration": {"type": "number", "label": "时长", "open": True, "min": 2, "max": 30, "step": 1, "default": 12},
                                          "generate_audio": {"type": "boolean", "label": "原生音轨", "open": True, "default": True}}},
                 pricing={"billing": "per_second", "per_second": 1})
    models = {obj["key"] for obj in call("GET", prefix + "models/options")}
    for model in [vision, video]:
        model_key = model["key"]
        if model_key not in models:
            call("POST", prefix + "models", {"body": model})
        else:
            call("PUT", prefix + "models/" + model_key, {"body": model})
        call("PUT", prefix + "models/" + model_key + "/enabled", {"enabled": True})
        print(model_key + " 已启用")


if __name__ == "__main__":
    main()
