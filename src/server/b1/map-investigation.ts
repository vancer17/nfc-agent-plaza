/** B1 会话地图调查。每次只查询当前问题需要的证据，不从地点密度推导销量或客流。 */
import "server-only";
import { z } from "zod";
import { baiduMapSource, type B1MapPlace, type B1MapPoint, type B1MapRequest, type B1MapResult, type MapReference } from "@/domain/b1/map-investigation";
import { wgs84ToGcj02 } from "../../../third-party/site-selection/geo";
import { createDomesticProvider } from "./maps/domestic";
import { baiduMapProvider } from "./maps/baidu";
import { getServerRuntimeConfig } from "@/config/runtime";
import { openStreetMapProvider } from "./maps/openstreetmap";
import { reconcilePlaces } from "./maps/merge";
import type { MapProvider, Nearby, GeocodeIssue } from "./maps/providers";

/** 周边工具未指定范围时使用的检索半径，单位为米。 */
export const defaultMapRadiusMeters = 800;

export const mapRequestSchema = z
  .object({
    address: z.string().trim().max(200).optional(),
    city: z.string().trim().max(60).optional(),
    discover: z.literal(true).optional(),
    keyword: z.string().trim().min(1).max(60).optional(),
    osmTags: z.array(z.string().trim().max(80).regex(/^[a-z][a-z0-9_]*(?::[a-z0-9_][a-z0-9_-]*)?$/)).min(1).max(8).optional(),
    origin: z.string().trim().max(200).optional(),
    radiusMeters: z.number().int().min(10).max(5000).optional(),
    shopName: z.string().trim().max(120).optional(),
    baiduPoiId: z.string().trim().min(1).max(128).optional(),
    center: z
      .object({
        lat: z.number().min(-90).max(90),
        lng: z.number().min(-180).max(180),
        crs: z.enum(["gcj02", "wgs84"]),
      })
      .strict()
      .optional(),
  })
  .strict();

/** 优先使用已配置的国内服务。只有未配置且允许公开检索时才选择备用地图。 */
export function configuredProviders(): MapProvider[] {
  const providers: MapProvider[] = [];
  const maps = getServerRuntimeConfig().maps;
  // 选定百度后不将同一门店的位置并发或自动转交其他平台。
  if (maps.baiduServerAk) return [baiduMapProvider(maps.baiduServerAk)];
  const amap = maps.amapKey;
  const qq = maps.tencentKey;
  if (amap) providers.push(createDomesticProvider("amap", amap));
  if (qq) providers.push(createDomesticProvider("tencent", qq));
  if (!providers.length && maps.osmFallback) providers.push(openStreetMapProvider());
  return providers;
}

/** 注册和恢复线程时统一判断当前地图是否提供独立的分类检索。 */
export function hasMapCategorySearch(): boolean {
  return configuredProviders().some(
    /** 国内地图通过关键词直接检索类别。 */
    (provider: MapProvider): boolean => !!provider.supportsOsmTags,
  );
}

/** 保留历史地图证据的通用形状，只有真正检索成功后才会有点位计数。 */
export function mapReceipt(label: string, keyword = "", radiusMeters = 0): B1MapResult {
  return {kind: "map", status: "ready", label, source: "", observedAt: new Date().toISOString(),
    crs: "gcj02", places: [], radiusMeters, keyword, notes: []};
}

/** 概览与定向检索都实际查询周边。仅核对中心点时不设定搜索半径。 */
export async function investigateMap(raw: B1MapRequest, signal?: AbortSignal): Promise<B1MapResult> {
  const input = mapRequestSchema.parse(raw);
  const { address = "", city = "", keyword = "", radiusMeters = defaultMapRadiusMeters, origin = "" } = input;
  const providers = configuredProviders();
  const search = input.discover || Boolean(keyword);
  const result = search ? mapReceipt(input.discover ? "周边地点概览" : "门店周边调查", keyword, radiusMeters)
    : mapReceipt(origin ? "步行路线核对" : "门店位置核对");
  const sources = providers.map(
    /** 未取得位置时只列出本次选用的地图来源。 */
    (provider: MapProvider): string => provider.source,
  ).join("、");
  /** 保存未能定位的具体原因，供会话决定是否需要店主补充位置。 */
  const issue = (code: NonNullable<B1MapResult["locationIssue"]>["code"]): NonNullable<B1MapResult["locationIssue"]> =>
    ({ code, address, scope: city, source: sources });
  if (!address && !input.center)
    return {
      ...result,
      status: "needs_input",
      locationIssue: issue("missing_address"),
      notes: ["请提供门店所在城市和详细地址，或确认门店所在的坐标。"],
    };
  if (!providers.length && !input.center)
    return {
      ...result,
      status: "unavailable",
      locationIssue: input.center ? undefined : issue("service_unavailable"),
      notes: ["此环境尚未配置地图服务。可以补充地址、地图截图或跳过周边调查。"],
    };
  const used = new Set<string>();
  const reasons = new Set<GeocodeIssue>();
  async function locate(text: string): Promise<B1MapPoint | undefined> {
    let responses = 0;
    for (const provider of providers) {
      try {
        const at = await provider.geocode(text, city, signal, reason => reasons.add(reason));
        responses++;
        if (at) {
          used.add(provider.source);
          return at;
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
    if (!responses) throw new Error("地址服务不可用");
  }
  let center: B1MapPoint | undefined;
  try {
    if (input.center) {
      const { lng, lat, crs } = input.center;
      center = {
        ...(crs === "wgs84" ? wgs84ToGcj02(lat, lng) : { lat, lng }),
        name: address || "已确认的门店位置",
      };
    } else center = await locate(address);
  } catch {
    signal?.throwIfAborted();
    return {
      ...result,
      status: "unavailable",
      locationIssue: issue("service_unavailable"),
      source: sources,
      notes: ["地址服务暂时不可用。可以稍后重试，或直接提供门店坐标。"],
    };
  }
  if (!center)
    return {
      ...result,
      status: "needs_input",
      locationIssue: issue(reasons.has("ambiguous") ? "ambiguous" : reasons.has("coarse") ? "coarse" : "no_match"),
      source: sources,
      notes: [reasons.has("ambiguous") ? "地图返回多个候选位置，需确认门店点位。" : reasons.has("coarse")
        ? "地图仅定位到街道或行政区域，需确认门店点位。" : "地图未匹配到能核实的门店点位。",
        "可在门店资料中选点，或补充详细门牌或坐标。"],
    };
  result.center = center;
  result.locationQuery = {address,scope:city};
  if (!providers.length) {
    result.source = "商户提供的门店位置";
    if (search || origin) {
      result.status = "unavailable";
      result.notes.push("已保留确认的门店位置。此环境尚未配置周边和步行服务。");
    }
    return result;
  }
  let partial = false;
  if (search) {
    const query = input.discover ? {} : { keyword, osmTags: input.osmTags };
    const searches = await Promise.allSettled(
      providers.map(
        /** 供应商只取得已核实的中心和本次查询条件。 */
        async (provider: MapProvider): Promise<Nearby> => provider.nearby(center, query, radiusMeters, signal),
      ),
    );
    signal?.throwIfAborted();
    const retrieved: Nearby[] = [];
    for (const [i, response] of searches.entries()) {
      if (response.status === "rejected") {
        partial = true;
        result.notes.push(providers[i].source + " 周边检索暂不可用或查询超出该服务支持范围。");
        continue;
      }
      const data = response.value;
      const source = providers[i].source;
      if (keyword && providers[i].supportsOsmTags) {
        result.label = input.osmTags ? "按类别检索周边" : "按名称检索周边";
        if (!input.osmTags) result.notes.push("本次只按地点名称检索，不能据此判断同类地点的分布。");
      }
      retrieved.push(data);
      used.add(source);
      if (data.limited)
        result.notes.push(source + " 仅返回距离或相关度靠前的一批地点，清单是本次检索样本。");
    }
    if (retrieved.length) {
      const rawCount = retrieved.reduce((n, x) => n + x.raw, 0);
      const records = retrieved
        .flatMap((x) => x.places)
        .filter((p) => (p.distanceMeters ?? Infinity) <= radiusMeters);
      const byId = !!input.baiduPoiId && used.has(baiduMapSource);
      const own = records.filter(
        /** 百度已保存入口按原始编号核对，避免店名标点差异或相邻同名分店造成误判。 */
        (p: B1MapPlace): boolean => byId ? p.references.some(
          /** 只使用同一地图来源的原始编号。 */
          (ref: MapReference): boolean => ref.source === baiduMapSource && ref.id === input.baiduPoiId,
        ) : !!input.shopName && p.name === input.shopName && (p.distanceMeters ?? Infinity) <= 15,
      );
      const matched = byId ? own.length > 0 : own.length === 1;
      const usable = matched ? records.filter((p) => !own.includes(p)) : records;
      if (matched) {
        result.matchedStore = own[0];
        result.notes.push(byId ? "与已保存门店入口编号一致的地点另列，不计入周边点位。"
          : "与本店名称一致且坐标相邻的候选记录另列，可按原始 ID 核查本店详情。");
      }
      const reconciliation = await reconcilePlaces(usable, signal);
      result.places = reconciliation.places;
      if (!reconciliation.checked) {
        partial = true;
        result.notes.push(
          "地点去重计算未完成，仅合并了相同来源 ID。其余地点保留原始记录，实体门店数量待核。",
        );
      }
      const ambiguous = result.places.filter((p) => p.needsReview).length;
      result.counts = {
        raw: rawCount,
        unique: result.places.length,
        ambiguous,
        removed: rawCount - usable.length,
        merged: usable.length - result.places.length,
      };
      if (ambiguous)
        result.notes.push(ambiguous + " 个近邻同名或近似点位保留待核。可用楼层、铺号和原始 ID 区分。");
      if (!result.places.length)
        result.notes.push("本次地图检索在指定半径内未取得匹配点位，仍可能有未收录的地点。");
      if (input.discover)
        result.notes.push("概览是附近地点样本。需要核实特定类别或名称时可单独检索，不能用概览判断某类地点是否存在。");
      result.notes.push(
        "点位距离为直线距离；地点数量仅描述地图收录情况，实际客流和经营变化需结合门店数据。",
      );
    }
  }
  if (origin) {
    try {
      const start = await locate(origin);
      if (!start) {
        partial = true;
        result.notes.push("尚未唯一定位步行起点，请补充具体写字楼、地铁出口或门牌。");
      } else {
        for (const provider of [...providers].reverse()) {
          try {
            result.route = await provider.walk(start, center, signal);
          } catch {
            signal?.throwIfAborted();
          }
          if (result.route) {
            used.add(provider.source);
            break;
          }
        }
        if (!result.route) {
          partial = true;
          result.notes.push("未取得可用步行路线；可确认两端出入口或稍后再查。");
        } else result.notes.push("步行距离与预计用时来自该来源的步行路网，尚未现场实走。");
      }
    } catch {
      signal?.throwIfAborted();
      partial = true;
      result.notes.push("起点地址服务暂不可用，步行路线待核实。");
    }
  }
  // 未取得任何检索响应时保留未知计数。中心点可用不代表周边服务可用。
  if (search && !result.counts && !result.route) {
    result.source = sources;
    result.status = "unavailable";
    return result;
  }
  result.source = [...used].join("、") || "商户提供的门店位置";
  if (providers.some((p) => p.source === "OpenStreetMap") && used.has("OpenStreetMap"))
    result.notes.push("地点来自 OpenStreetMap 社区数据，国内门牌和室内楼层可能收录不全。");
  result.status = partial ? "partial" : "ready";
  return result;
}
