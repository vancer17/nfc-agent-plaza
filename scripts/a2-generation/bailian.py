"""A2 百炼渠道、插件及模型对账。仅部署端管理账号可写，不向外部供应商发起请求。"""
from lianjing import Client, Models, SetupError


# 原生协议插件由连镜本体内嵌，在模型注册前对照服务实际加载的插件清单。
VIDEO_PLUGIN = "alibaba-video"
VIDEO_VERSION = "1.1.1"


def choice(label: str, choices: list[str], default: str) -> dict:
    """构建插件声明所需的有默认值枚举参数。"""
    return {"label": label, "type": "enum", "open": True, "options": choices, "default": default}


def definitions(models: Models) -> tuple[dict, dict]:
    """从站点映射派生连镜模型正文，保留到店分镜与视频插件的能力和定价契约。"""
    common = {"sort": 10, "vendor": "alibaba", "enabled": False}
    vision = dict(common, key=models.text_alias, label="到店分镜导演", kind="agent",
                  channels=[{"channel": "a2-bailian-vision", "upstream_model": models.vision_model,
                             "api_format": "openai"}],
                  capabilities={"vision": True, "context": {"window": 128000, "output": 8192},
                                "prompt": {"max_length": 20000}},
                  pricing={"billing": "token", "token": {"in": 1, "out": 1}})
    video = dict(common, key=models.video_alias, label="万相 3.0 文生视频与多图参考", kind="video",
                 channels=[{"channel": "a2-bailian-video", "upstream_model": models.video_model,
                            "protocol": {"plugin": VIDEO_PLUGIN, "version": VIDEO_VERSION,
                                         "settings": {"as": "dataUrl"}}}],
                 capabilities={"ops": ["omni", "t2v"], "prompt": {"max_length": 20000},
                               "refs": {"image": {"on": True, "max": 10, "max_mb": 20}},
                               "params": {"resolution": choice("分辨率", ["480P", "720P", "1080P"], "720P"),
                                          "aspect_ratio": choice("画幅", ["9:16", "16:9", "1:1"], "9:16"),
                                          "duration": {"type": "number", "label": "时长", "open": True,
                                                       "min": 2, "max": 30, "step": 1, "default": 12},
                                          "generate_audio": {"type": "boolean", "label": "原生音轨",
                                                             "open": True, "default": True}}},
                 pricing={"billing": "per_second", "per_second": 1})
    return vision, video


def configure(admin: Client, models: Models, key: str) -> None:
    """校验内置插件，对账现有资源；凭据是否变化只在连镜解密端判断，不返回明文。"""
    prefix = "/admin/ai/"
    plugin = admin.call("GET", prefix + "plugins/" + VIDEO_PLUGIN)
    if (not isinstance(plugin, dict) or not plugin.get("enabled") or plugin.get("source") != "builtin"
            or not any(item["version"] == VIDEO_VERSION for item in plugin["versions"])):
        raise SetupError(f"连镜未加载内置 {VIDEO_PLUGIN} {VIDEO_VERSION} 插件。")
    channels = {obj["key"] for obj in admin.call("GET", prefix + "channels/options")}
    for channel, title, url in [
        ("a2-bailian-vision", "A2 百炼视觉", models.vision_url.removesuffix("/v1")),
        ("a2-bailian-video", "A2 百炼视频", models.video_url),
    ]:
        path = prefix + "channels/" + channel
        desired = {"name": title, "base_url": url, "rate_limit": {"rps": 3, "max_concurrency": 4, "max_running": 0}}
        if channel not in channels:
            admin.call("POST", prefix + "channels", {"key": channel, **desired})
        else:
            current = admin.call("GET", path)
            if not current["enabled"] or any(current[k] != value for k, value in desired.items()):
                admin.call("PUT", path, {**desired, "enabled": True})
        admin.call("PUT", path + "/secret", {"value": key})

    registered = {obj["key"] for obj in admin.call("GET", prefix + "models/options")}
    for model in definitions(models):
        model_key = model["key"]
        path = prefix + "models/" + model_key
        current = None
        if model_key not in registered:
            admin.call("POST", prefix + "models", {"body": model})
        else:
            current = admin.call("GET", path)
            if current["body"] != model:
                admin.call("PUT", path, {"body": model})
        if not current or not current["enabled"]:
            admin.call("PUT", path + "/enabled", {"enabled": True})
    print("连镜内置插件、百炼渠道和分镜及视频模型已核验。")
