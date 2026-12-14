/** 商家确认的门店入口与地图显示坐标。地图定位和顾客阅读的文字地址独立。 */
import { z } from "zod";
import { wgs84ToGcj02 } from "../../third-party/site-selection/geo";

export const shopMapPinSchema = z
  .object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
    crs: z.enum(["wgs84", "gcj02"]),
    label: z.string().trim().min(1).max(160),
    source: z.enum(["manual", "device", "amap", "tencent", "osm", "baidu"]),
    // 选中原始门店时保留其身份；手动微调的入口不再代表该 POI 的中心。
    providerPoiId: z.string().trim().min(1).max(128).optional(),
  })
  .strict()
  .refine((pin) => pin.source !== "baidu" || pin.crs === "gcj02", {
    message: "请先把百度地图入口转换为 GCJ-02。",
    path: ["crs"],
  })
  .refine((pin) => !pin.providerPoiId || pin.source === "baidu", {
    message: "请核对地点来源。",
    path: ["providerPoiId"],
  });

export type ShopMapPin = z.infer<typeof shopMapPinSchema>;
export interface MapPinCandidate {
  pin: ShopMapPin;
  address: string;
  id?: string;
  category?: string;
  kind?: "place" | "landmark";
}

type Position = Pick<ShopMapPin, "lat" | "lng">;

/** Leaflet 的 OSM 底图和设备 GPS 用 WGS84。高德/腾讯候选保留原坐标直至确定渲染底图。 */
export function pinToWgs84(pin: Position & Pick<ShopMapPin, "crs">): Position {
  let guess = { lat: pin.lat, lng: pin.lng };
  if (pin.crs === "wgs84") return guess;
  for (let i = 0; i < 4; i++) {
    const projected = wgs84ToGcj02(guess.lat, guess.lng);
    guess = { lat: guess.lat + pin.lat - projected.lat, lng: guess.lng + pin.lng - projected.lng };
  }
  return guess;
}

/** 顾客绘图所需的显示坐标与对应底图；百度浏览器 AK 供域名受限的 JS SDK 使用。 */
export type StorefrontMapDisplay =
  | { provider: "osm"; crs: "wgs84"; lat: number; lng: number }
  | { provider: "baidu"; crs: "bd09ll"; lat: number; lng: number; browserAk: string };
