/** 候选仅供预览，保存入口由经营者明确提交。 */
import "server-only";
import { z } from "zod";
import type { MapPinCandidate, ShopMapPin } from "@/domain/shop-map";
import { buildUrl, list, object, point, word, type Coordinates } from "@/server/b1/maps/providers";
import { getOpenMap } from "@/server/b1/maps/openstreetmap";
import { wgs84ToGcj02 } from "../../../third-party/site-selection/geo";
import {
  containsPosition,
  coordinatePair,
  domesticMapRequest,
  photonRegion,
  regionContainsFocus,
  resolveSearchRegion,
  sameArea,
  searchProviders,
} from "./map-search-region";
import { ShopError } from "./http";

export const pinSearchSchema = z
  .object({
    mode: z.enum(["search", "suggest", "region"]).default("search"),
    query: z.string().trim().max(200).default(""),
    city: z.string().trim().max(60).default(""),
    district: z.string().trim().max(60).default(""),
    focus: z
      .object({ lat: z.number().min(-90).max(90), lng: z.number().min(-180).max(180) })
      .strict()
      .optional(),
  })
  .strict()
  .refine((p) => p.mode === "region" || p.query.length > 0, {
    path: ["query"],
    message: "请输入店名或附近地标。",
  });

type Input = z.infer<typeof pinSearchSchema>;
type Provider = ReturnType<typeof searchProviders>[number];
type Kind = "place" | "landmark";
type Candidate = MapPinCandidate & { kind: Kind; category: string; id?: string };
type Suggestion = { name: string; address: string; category: string };
type Results = {
  candidates: Candidate[];
  suggestions: Suggestion[];
  provider?: Provider["source"];
  coverageLimited?: boolean;
};
const empty = (): Results => ({ candidates: [], suggestions: [] });
const addressParts = (...parts: unknown[]) => [...new Set(parts.map(word).filter(Boolean))].join(" ");

function isPublicPhoton(provider: Provider) {
  return provider.source === "osm" && /(^|\.)komoot\.(?:io|de)$/.test(new URL(provider.endpoint).hostname);
}

function addRow(
  out: Results,
  row: Suggestion,
  at: Coordinates | undefined,
  source: ShopMapPin["source"],
  id: string,
  kind: Kind,
  textTips: boolean,
) {
  if (!row.name) return;
  if (!at) {
    if (textTips && !out.suggestions.some((s) => s.name === row.name && s.address === row.address))
      out.suggestions.push(row);
    return;
  }
  if (out.candidates.some((c) => c.pin.label === row.name && c.pin.lat === at.lat && c.pin.lng === at.lng))
    return;
  out.candidates.push({
    pin: { ...at, source, crs: source === "osm" ? "wgs84" : "gcj02", label: row.name.slice(0, 160) },
    address: row.address,
    category: row.category,
    id: id || undefined,
    kind,
  });
}

const amapCategories: Record<string, string> = {
  "05": "餐饮",
  "06": "购物",
  "07": "生活服务",
  "09": "医疗",
  "10": "住宿",
  "12": "商务住宅",
  "13": "政府机构",
  "15": "交通设施",
  "16": "金融机构",
  "18": "道路",
  "19": "地名",
};
function domesticKind(category: string, typecode: string): Kind {
  return /^(12|13|15|16|18|19)/.test(typecode) ||
    /政府|行政地名|道路|住宅区|小区|公交|地铁|交通设施|产业园|园区|银行/.test(category)
    ? "landmark"
    : "place";
}

async function domesticCandidates(provider: Provider, input: Input, signal: AbortSignal): Promise<Results> {
  const { query, city, district, focus, mode } = input;
  const suggest = mode === "suggest";
  const at = focus && wgs84ToGcj02(focus.lat, focus.lng);
  const result = empty();
  if (provider.source === "amap") {
    const data = suggest
      ? await domesticMapRequest(
          provider,
          "/v3/assistant/inputtips",
          {
            keywords: query,
            city,
            citylimit: city ? "true" : "",
            location: at ? at.lng + "," + at.lat : "",
          },
          signal,
        )
      : await domesticMapRequest(
          provider,
          "/v5/place/text",
          {
            keywords: query,
            region: city,
            city_limit: city ? "true" : "",
            page_size: "12",
          },
          signal,
        );
    const rows = suggest ? data.tips : data.pois;
    if (!Array.isArray(rows)) throw new Error("地点列表不完整");
    for (const p of rows.map(object)) {
      const cityName = word(p.cityname),
        districtName = word(p.adname),
        admin = word(p.district);
      // city_limit/citylimit fixes the city upstream even when the provider omits individual cityname fields.
      if (city && cityName && !sameArea(city, cityName)) continue;
      if (district && !(sameArea(districtName, district) || admin.includes(district))) continue;
      const typecode = word(p.typecode);
      const category =
        word(p.type).split(";").filter(Boolean).at(-1) || amapCategories[typecode.slice(0, 2)] || "";
      addRow(
        result,
        { name: word(p.name), address: addressParts(admin || cityName, districtName, p.address), category },
        suggest && !word(p.id) ? undefined : coordinatePair(p.location),
        "amap",
        word(p.id),
        domesticKind(category, typecode),
        suggest,
      );
    }
  } else {
    const tips = suggest || !city; // Tencent requires a region or an explicit spatial boundary for place/search.
    const data = tips
      ? await domesticMapRequest(
          provider,
          "/ws/place/v1/suggestion/",
          {
            keyword: query,
            region: city,
            region_fix: city ? "1" : "",
            page_size: "12",
            location: at ? at.lat + "," + at.lng : "",
          },
          signal,
        )
      : await domesticMapRequest(
          provider,
          "/ws/place/v1/search",
          {
            keyword: query,
            boundary: "region(" + city + ",0" + (at ? "," + at.lat + "," + at.lng : "") + ")",
            page_size: "12",
            page_index: "1",
          },
          signal,
        );
    if (!Array.isArray(data.data)) throw new Error("地点列表不完整");
    for (const p of data.data.map(object)) {
      const admin = object(p.ad_info),
        cityName = word(admin.city) || word(p.city);
      const districtName = word(admin.district) || word(p.district);
      if (city && cityName && !sameArea(cityName, city)) continue;
      if (district && !sameArea(districtName, district) && !word(p.address).includes(district)) continue;
      const location = object(p.location),
        category = word(p.category);
      addRow(
        result,
        { name: word(p.title), address: addressParts(cityName, districtName, p.address), category },
        point(location.lng, location.lat),
        "tencent",
        word(p.id),
        tips && Number(p.type) > 0 ? "landmark" : domesticKind(category, ""),
        suggest,
      );
    }
  }
  return result;
}

const osmCategories: Record<string, string> = {
  restaurant: "餐饮",
  cafe: "咖啡馆",
  fast_food: "快餐",
  bank: "银行",
  townhall: "政府机关",
  residential: "住宅区",
  school: "学校",
  hospital: "医院",
  bus_stop: "公交站",
  park: "公园",
};
async function photonCandidates(provider: Provider, input: Input, signal: AbortSignal): Promise<Results> {
  const { query, city, district } = input;
  const region = await photonRegion(provider.endpoint, city, district, signal);
  if (!city && district && !region) return empty();
  const focus =
    input.focus && region && containsPosition(region.bbox, input.focus)
      ? input.focus
      : region?.center || (!city && !district ? input.focus : undefined);
  const data = await getOpenMap(
    buildUrl(provider.endpoint + "/api/", {
      q: query,
      limit: "12",
      countrycode: "cn",
      bbox: region?.bbox?.join(",") || "",
      lat: focus ? String(focus.lat) : "",
      lon: focus ? String(focus.lng) : "",
    }),
    signal,
  );
  if (!Array.isArray(data.features)) throw new Error("地点列表不完整");
  const out = empty(),
    scopedCity = city || region?.city || "";
  for (const feature of data.features.map(object)) {
    const p = object(feature.properties),
      xy = list(object(feature.geometry).coordinates);
    const at = point(xy[0], xy[1]);
    if (!at || !containsPosition(region?.bbox, at)) continue;
    const areas = [p.city, p.county, p.district, p.state, p.name].map(word).filter(Boolean);
    // Do not trust a relevance bias/bounding rectangle to validate a result from another city.
    const cityAreas = [p.city, p.county, p.state, p.type === "city" ? p.name : ""].map(word);
    if (scopedCity && !cityAreas.some((area) => sameArea(area, scopedCity))) continue;
    if (district && !areas.some((area) => sameArea(area, district))) {
      const reportedDistrict = [p.district, p.county]
        .map(word)
        .some((area) => /[区县]$/.test(area) && !area.endsWith("自治区"));
      if (reportedDistrict || !region?.bbox) continue;
    }
    const key = word(p.osm_key),
      value = word(p.osm_value),
      type = word(p.type);
    const shop =
      key === "shop" ||
      (key === "amenity" && ["restaurant", "cafe", "fast_food", "pub", "bar", "food_court"].includes(value)) ||
      (key === "tourism" && ["hotel", "guest_house", "hostel"].includes(value));
    const category =
      osmCategories[value] ||
      (key === "shop" ? "商店" : type === "street" || key === "highway" ? "道路" : "地标");
    const address = addressParts(p.state, p.city, p.county, p.district, p.street, p.housenumber);
    addRow(
      out,
      { name: word(p.name) || address, address, category },
      at,
      "osm",
      p.osm_id ? word(p.osm_type) + String(p.osm_id) : "",
      shop ? "place" : "landmark",
      false,
    );
  }
  return out;
}

/** 按当前配置依次查询地点服务，并在空结果时保留实际数据源及覆盖范围。 */
export async function searchMapPin(input: Input, signal: AbortSignal) {
  if (input.mode === "region") {
    const region = await resolveSearchRegion(input.city, input.district, signal);
    return {
      candidates: [],
      region: region ?? null,
      ...(region === null && !input.city && input.district ? { needsCity: true } : {}),
      ...(input.focus
        ? { focusMatches: region ? await regionContainsFocus(region, input.focus, signal) : false }
        : {}),
    };
  }
  const providers = searchProviders().filter((p) => input.mode !== "suggest" || !isPublicPhoton(p));
  if (input.mode === "suggest" && !providers.length) return { ...empty(), manualSearchOnly: true };
  // An unqualified district name can occur in several cities. Never expand it into a national POI query.
  if (!input.city && input.district) {
    const region = await resolveSearchRegion("", input.district, signal);
    if (!region) return { ...empty(), needsCity: true };
    input = { ...input, city: region.city };
  }
  let failed = !providers.length,
    lastProvider: Provider["source"] | undefined;
  for (const provider of providers) {
    signal.throwIfAborted();
    lastProvider = provider.source;
    try {
      const result =
        provider.source === "osm"
          ? await photonCandidates(provider, input, signal)
          : await domesticCandidates(provider, input, signal);
      if (result.candidates.length || result.suggestions.length) {
        return {
          ...result,
          provider: provider.source,
          ...(provider.source === "osm" ? { coverageLimited: true } : {}),
        };
      }
    } catch {
      signal.throwIfAborted();
      failed = true;
    }
  }
  if (failed) throw new ShopError(503, "地点服务暂时不可用，请重试或在地图上标注实际入口。");
  return {
    ...empty(),
    ...(lastProvider ? { provider: lastProvider } : {}),
    ...(lastProvider === "osm" ? { coverageLimited: true } : {}),
  };
}
