/** 百度地图展示与门店入口共用官方 geoconv；搜索联想由浏览器地图 SDK 完成。 */
import "server-only";
import { z } from "zod";
import { getServerRuntimeConfig } from "@/config/runtime";
import { buildUrl, getJson, object, point } from "@/server/b1/maps/providers";
import { ShopError } from "./http";

export const baiduConversionSchema = z
  .object({
    mode: z.literal("convert"),
    from: z.enum(["bd09ll", "gcj02", "wgs84"]),
    to: z.enum(["bd09ll", "gcj02"]),
    point: z.object({ lng: z.number().min(-180).max(180), lat: z.number().min(-90).max(90) }).strict(),
  })
  .strict()
  .refine(({ from, to }) => (from === "bd09ll" ? to === "gcj02" : to === "bd09ll"), {
    message: "请选择可转换的坐标系。",
    path: ["to"],
  });

// 百度 geoconv v2 的 model 同时规定输入、输出坐标系。
const modelBySource = { bd09ll: "5", gcj02: "1", wgs84: "2" } as const;

export async function convertBaiduCoordinate(
  input: z.infer<typeof baiduConversionSchema>,
  signal?: AbortSignal,
) {
  const ak = getServerRuntimeConfig().maps.baiduBrowserAk;
  if (!ak) throw new ShopError(503, "百度地图坐标服务尚未配置。");

  const url = buildUrl("https://api.map.baidu.com/geoconv/v2/", {
    coords: [input.point.lng, input.point.lat].join(","),
    model: modelBySource[input.from],
    output: "json",
    ak,
  });
  let data: Record<string, unknown>;
  try {
    data = await getJson(url, signal);
  } catch {
    signal?.throwIfAborted();
    throw new ShopError(503, "百度地图坐标服务暂时不可用，请重试。");
  }
  const status = String(data.status);
  if (status !== "0") {
    const permissionError = ["5", "101", "200", "201", "203", "210", "211", "220", "240"].includes(status);
    throw new ShopError(
      503,
      permissionError ? "百度地图坐标转换未获授权。" : "百度地图暂未完成坐标转换，请重试。",
    );
  }
  const row = object(Array.isArray(data.result) && data.result.length === 1 ? data.result[0] : undefined);
  const converted = point(row.x, row.y);
  if (!converted) throw new ShopError(503, "百度地图返回的坐标无效，请重试。");
  return { point: converted, crs: input.to };
}

type MapPoint = { lat: number; lng: number };
const storefrontPoints = new Map<string, Promise<MapPoint>>();

/** 同一已保存入口的并发访问共享转换。缓存只保存显示坐标，访问资格由卡号逐次核验。 */
export function getStorefrontBaiduPoint(point: MapPoint): Promise<MapPoint> {
  const { lat, lng } = point;
  const key = `${lng},${lat}`;
  const previous = storefrontPoints.get(key);
  if (previous) return previous;

  const conversion = convertBaiduCoordinate({ mode: "convert", from: "gcj02", to: "bd09ll", point: { lat, lng } })
    .then(result => result.point)
    .catch((error: unknown) => {
      if (storefrontPoints.get(key) === conversion) storefrontPoints.delete(key);
      throw error;
    });
  const oldest = storefrontPoints.keys().next();
  if (storefrontPoints.size >= 128 && !oldest.done) storefrontPoints.delete(oldest.value);
  storefrontPoints.set(key, conversion);
  return conversion;
}
