"""C1 同父稿制作。只调整本项指定的画幅和样式，复用已授权的原轨及 FireRed 渲染。"""

from __future__ import annotations

from typing import Any, TYPE_CHECKING

if TYPE_CHECKING:
    from open_storyline.config import Settings
    from speech import Delivery

Data = dict[str, Any]


def variant_inputs(inputs: Data) -> Data:
    """在最后一次渲染绑定商户指定的画幅、门店风格，禁止将授权转移给另一份标志。"""
    variant = inputs.get("variant")
    if not variant:
        return inputs
    params = inputs.copy()
    if variant.get("aspect"):
        params["aspect_ratio"] = variant["aspect"]
        if not variant["creative"]:
            # 直接转换时完整保留原片内容。创意改编允许助手根据画面调整构图。
            params["clip_compose_mode"] = "padding"
    brand = variant.get("brand")
    if not brand:
        return params
    params.update(brand["typography"])
    tracks = inputs["plan_timeline"]["tracks"].copy()
    last = tracks["video"][-1]["timeline_window"]
    end = last["end"]
    if brand.get("fadeMs"):
        effects = [fx for fx in tracks.get("effects", []) if fx["kind"] != "fade_out"]
        effects.append({"kind": "fade_out", "durationMs": min(brand["fadeMs"], end - last["start"]),
                        "targetId": f"shot-{len(tracks['video'])}"})
        tracks["effects"] = effects
    logo = variant.get("logoId")
    if logo:
        if not inputs["authorizedLayers"].get(logo, {}).get("logo"):
            raise ValueError("所选标志不在本次门店授权内")
        layout = brand["logo"]
        start = max(0, end - layout.get("tailMs", end))
        layers = [layer for layer in tracks.get("decorations", [])
                  if not layer["assetId"].startswith("photo_")]
        layers.append({"assetId": logo, "position": layout["position"], "widthPercent": layout["widthPercent"],
                       "timeline_window": {"start": start, "end": end}})
        tracks["decorations"] = layers
    params["plan_timeline"] = {"tracks": tracks}
    return params


async def variant_request(cfg: Settings, job: Data, sources: Data) -> Delivery:
    """仅换画幅或套用风格时直接重用原版可编辑快照，无需对话推理。"""
    from revisions import read_snapshot
    from speech import render_snapshot

    base = read_snapshot(job["baseDir"], {item["id"]: name for name, item in sources.items()})
    return await render_snapshot(cfg, job, sources, base["tracks"], base["style"], "已生成候选，原稿保持不变。")
