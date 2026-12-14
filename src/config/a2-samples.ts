/** 经营者可选的原创插画样片包，与 OpenChatCut 制作脚本共用素材清单。 */
import { A2_FPS, type A2Asset, type A2Platform, type A2Sample } from "@/domain/a2/model";
import type { ShopConfig } from "@/domain/shops";
import manifest from "./a2-scenes.json";

const assets: A2Asset[] = Object.entries(manifest.assetNames).map(([key, name]) => ({
  id: `noodle-${key}`,
  name,
  kind: "image",
  url: `/a2/${manifest.assets[key as keyof typeof manifest.assets]}`,
  width: manifest.width,
  height: manifest.height,
  durationFrames: null,
}));

/** 仅提供经营者主动启用的插画包素材。 */
export function getA2Assets(pack: ShopConfig["a2SamplePack"]): A2Asset[] {
  return pack === "noodle" ? assets : [];
}

/** 依据同一份源镜头清单创建独立的可编辑草稿，按所选平台应用文案。 */
export function getA2Samples(pack: ShopConfig["a2SamplePack"], platform: A2Platform): A2Sample[] {
  if (pack !== "noodle") return [];
  return manifest.samples.map((sample) => {
    const [name, ...captions] = sample.variants[platform];
    return {
      id: sample.id,
      name,
      coverUrl: `/a2/${sample.id}.webp`,
      videoUrl: `/a2/${sample.id}.mp4`,
      shots: sample.shots.map((shot, index) => ({
        id: `${sample.id}-${index}`,
        assetId: `noodle-${shot.asset}`,
        startFrame: 0,
        durationFrames: Math.round(shot.seconds * A2_FPS),
        text: captions[index] ?? "",
        fit: "cover",
        muted: true,
        replaceable: true,
      })),
    };
  });
}
