/** 店主选点的行政区参照。行政中心和边界只用于搜索、定位视图。 */
import "server-only";
import { wgs84ToGcj02 } from "../../../third-party/site-selection/geo";
import { pinToWgs84 } from "@/domain/shop-map";
import { getServerRuntimeConfig } from "@/config/runtime";
import { buildUrl, getJson, list, object, point, word, type Coordinates } from "@/server/b1/maps/providers";
import { getOpenMap } from "@/server/b1/maps/openstreetmap";
import { ShopError } from "./http";

type Provider = { source: "amap" | "tencent" | "osm"; endpoint: string; key: string };
export interface SearchRegion {
  city: string;
  district?: string;
  center: Coordinates;
  bbox?: [number, number, number, number];
  zoom: number;
}

export function searchProviders(): Provider[] {
  const providers: Provider[] = [];
  const maps = getServerRuntimeConfig().maps;
  const amap = maps.amapKey;
  const tencent = maps.tencentKey;
  if (amap) providers.push({ source: "amap", endpoint: "https://restapi.amap.com", key: amap });
  if (tencent) providers.push({ source: "tencent", endpoint: "https://apis.map.qq.com", key: tencent });
  if (maps.osmFallback)
    providers.push({
      source: "osm",
      endpoint: (maps.photonUrl || "https://photon.komoot.io").replace(/\/+$/, ""),
      key: "",
    });
  return providers;
}

export async function domesticMapRequest(
  provider: Provider,
  path: string,
  args: Record<string, string>,
  signal: AbortSignal,
) {
  const data = await getJson(buildUrl(provider.endpoint + path, { ...args, key: provider.key }), signal);
  if (provider.source === "amap" ? data.status !== "1" : data.status !== 0)
    throw new Error("地点服务未成功响应");
  return data;
}

/** 逐一尝试配置的服务。至少一路故障且没有命中时，不能向用户声称本地确无该地点。 */
export async function firstMapResult<T>(
  providers: Provider[],
  signal: AbortSignal,
  read: (provider: Provider) => Promise<T | undefined>,
): Promise<T | undefined> {
  let failed = !providers.length;
  for (const provider of providers) {
    signal.throwIfAborted();
    try {
      const value = await read(provider);
      if (value !== undefined) return value;
    } catch {
      signal.throwIfAborted();
      failed = true;
    }
  }
  if (failed) throw new ShopError(503, "地点服务暂时不可用，请重试或在地图上标注实际入口。");
}

export function sameArea(a: string, b: string) {
  const trim = (s: string) => s.trim().replace(/(?:特别行政区|自治州|市|区|县)$/u, "");
  return Boolean(a && b && (a === b || trim(a) === trim(b)));
}

export function containsPosition(bbox: SearchRegion["bbox"], p: Coordinates) {
  return !bbox || (p.lng >= bbox[0] && p.lat >= bbox[1] && p.lng <= bbox[2] && p.lat <= bbox[3]);
}

export function coordinatePair(value: unknown) {
  const [lng, lat] = word(value).split(",");
  return point(lng, lat);
}

function extent(value: unknown): SearchRegion["bbox"] {
  const values = list(value);
  const a = point(values[0], values[1]),
    b = point(values[2], values[3]);
  if (a && b && a.lat !== b.lat && a.lng !== b.lng) {
    return [Math.min(a.lng, b.lng), Math.min(a.lat, b.lat), Math.max(a.lng, b.lng), Math.max(a.lat, b.lat)];
  }
}

export async function photonRegion(endpoint: string, city: string, district: string, signal: AbortSignal) {
  if (!city && !district) return;
  const q = [city, district].filter(Boolean).join(" ");
  const data = await getOpenMap(buildUrl(endpoint + "/api/", { q, countrycode: "cn", limit: "15" }), signal);
  if (!Array.isArray(data.features)) throw new Error("行政区服务响应有误");
  const hits = new Map<string, SearchRegion>();
  for (const row of data.features.map(object)) {
    const p = object(row.properties),
      coords = list(object(row.geometry).coordinates);
    const center = point(coords[0], coords[1]),
      name = word(p.name),
      type = word(p.type);
    // Photon also returns businesses with the administrative name in their title.
    if (!center || !["city", "county", "district", "state"].includes(type) || !sameArea(district || city, name))
      continue;
    const parent = word(p.city) || (/^(?:北京|天津|上海|重庆)市?$/.test(word(p.state)) ? word(p.state) : "");
    if (district && (!parent || (city && !sameArea(city, parent)))) continue;
    const resolvedCity = district ? parent : name;
    hits.set([word(p.state), resolvedCity, name].join("/"), {
      city: resolvedCity,
      district: district ? name : undefined,
      center,
      bbox: extent(p.extent),
      zoom: district ? 13 : 11,
    });
  }
  if (hits.size > 1) return null;
  if (hits.size === 1) return [...hits.values()][0];
}

async function administrativeRows(
  provider: Provider,
  keyword: string,
  signal: AbortSignal,
  withShape = true,
): Promise<Record<string, unknown>[]> {
  const amap = provider.source === "amap";
  const shapeRequest = withShape && (amap || /^\d{6}$/.test(keyword));
  let data: Record<string, unknown>;
  try {
    data = amap
      ? await domesticMapRequest(
          provider,
          "/v3/config/district",
          { keywords: keyword, subdistrict: "0", extensions: shapeRequest ? "all" : "base", offset: "20" },
          signal,
        )
      : await domesticMapRequest(
          provider,
          "/ws/district/v1/search",
          { keyword, get_polygon: shapeRequest ? "1" : "" },
          signal,
        );
  } catch (error) {
    signal.throwIfAborted();
    if (shapeRequest) return administrativeRows(provider, keyword, signal, false);
    throw error;
  }
  const rows = amap ? data.districts : data.result;
  if (!Array.isArray(rows)) throw new Error("行政区域数据不完整");
  if (amap && Number(data.count) > rows.length) return []; // an incomplete nationwide name list is ambiguous
  return (amap ? rows : rows.flat()).map(object);
}

function domesticAreaBounds(
  provider: Provider,
  row: Record<string, unknown>,
  center: Coordinates,
): SearchRegion["bbox"] {
  // AMap polyline is a complete untruncated string; the generic word() helper only reads labels.
  function bounds(points: Coordinates[]): SearchRegion["bbox"] {
    if (points.length < 3) return;
    let west = 180,
      south = 90,
      east = -180,
      north = -90;
    for (const at of points) {
      const p = pinToWgs84({ ...at, crs: "gcj02" });
      west = Math.min(west, p.lng);
      east = Math.max(east, p.lng);
      south = Math.min(south, p.lat);
      north = Math.max(north, p.lat);
    }
    const bbox: SearchRegion["bbox"] = [west, south, east, north];
    if (west < east && south < north && containsPosition(bbox, center)) return bbox;
  }
  if (provider.source === "amap") {
    if (typeof row.polyline !== "string") return;
    return bounds(
      row.polyline
        .split(/[;|]/)
        .map(coordinatePair)
        .filter((p) => p !== undefined),
    );
  }
  const rings = list(row.polygon).map(list);
  // Accept a Tencent flat coordinate ring only in the orientation consistent with its reported city center.
  for (const swap of [false, true]) {
    const points: Coordinates[] = [];
    for (const ring of rings) {
      for (let i = 0; i + 1 < ring.length; i += 2) {
        const p = swap ? point(ring[i + 1], ring[i]) : point(ring[i], ring[i + 1]);
        if (p) points.push(p);
      }
    }
    const bbox = bounds(points);
    if (bbox) return bbox;
  }
}

async function domesticRegion(provider: Provider, city: string, district: string, signal: AbortSignal) {
  const amap = provider.source === "amap";
  let query = district || city;
  let cityName = city;
  // Qualify common names (e.g. 朝阳区) by official administrative code, obtained for this exact city/district.
  if (district && city) {
    const address = city + district;
    const data = amap
      ? await domesticMapRequest(provider, "/v3/geocode/geo", { address, city }, signal)
      : await domesticMapRequest(provider, "/ws/geocoder/v1/", { address, region: city }, signal);
    if (amap && (!Array.isArray(data.geocodes) || data.geocodes.length !== 1)) return;
    const row = amap ? object(list(data.geocodes)[0]) : object(data.result);
    const info = amap ? row : object(row.address_components);
    cityName = word(info.city) || word(info.province);
    const adcode = String((amap ? row.adcode : object(row.ad_info).adcode) ?? "");
    if (!sameArea(city, cityName) || !sameArea(district, word(info.district)) || !/^\d{6}$/.test(adcode))
      return;
    query = adcode;
  }
  const rows = await administrativeRows(provider, query, signal);
  const nameOf = (r: Record<string, unknown>) => word(amap ? r.name : r.fullname);
  const codeOf = (r: Record<string, unknown>) => String(amap ? r.adcode : r.id);
  const hits = rows.filter(
    (r) => sameArea(nameOf(r), district || city) && (!/^\d{6}$/.test(query) || codeOf(r) === query),
  );
  const codes = new Set(hits.map(codeOf));
  if (codes.size > 1) return null;
  if (!codes.size) return;
  let row = hits[0];
  const code = codeOf(row);
  if (!/^\d{6}$/.test(code)) return;
  if (!amap && !row.polygon && query !== code) {
    // get_polygon is honored on a single adcode only. Lack of shape entitlement still permits center/identity.
    try {
      const geometry = await administrativeRows(provider, code, signal);
      row = geometry.find((r) => codeOf(r) === code) || row;
    } catch {
      signal.throwIfAborted();
    }
  }
  const loc = object(row.location);
  const at = amap ? coordinatePair(row.center) : point(loc.lng, loc.lat);
  if (!at) return;
  if (district && !city) {
    const info = await administrativeAddress(provider, at, signal);
    cityName = word(info.city) || word(info.province);
    if (!cityName || !sameArea(word(info.district), district) || (info.adcode && String(info.adcode) !== code))
      return;
  }
  const center = pinToWgs84({ ...at, crs: "gcj02" });
  return {
    city: district ? cityName : nameOf(row),
    district: district ? nameOf(row) : undefined,
    center,
    bbox: domesticAreaBounds(provider, row, center),
    zoom: district ? 13 : 11,
  } satisfies SearchRegion;
}

const regions = new Map<string, { value: SearchRegion; expires: number }>();
export async function resolveSearchRegion(city: string, district: string, signal: AbortSignal) {
  if (!city && !district) return;
  const providers = searchProviders();
  const key = JSON.stringify([providers.map((p) => p.endpoint), city, district]);
  const cached = regions.get(key);
  if (cached && cached.expires > Date.now()) return cached.value;
  const value = await firstMapResult(providers, signal, (p) =>
    p.source === "osm"
      ? photonRegion(p.endpoint, city, district, signal)
      : domesticRegion(p, city, district, signal),
  );
  if (value) {
    if (regions.size >= 128) regions.delete(regions.keys().next().value as string);
    regions.set(key, { value, expires: Date.now() + 300000 });
  }
  return value;
}

async function administrativeAddress(provider: Provider, at: Coordinates, signal: AbortSignal) {
  if (provider.source === "amap") {
    const data = await domesticMapRequest(
      provider,
      "/v3/geocode/regeo",
      {
        location: at.lng + "," + at.lat,
        extensions: "base",
      },
      signal,
    );
    return object(object(data.regeocode).addressComponent);
  }
  const data = await domesticMapRequest(
    provider,
    "/ws/geocoder/v1/",
    {
      location: at.lat + "," + at.lng,
      get_poi: "0",
    },
    signal,
  );
  return object(object(data.result).ad_info);
}

/** 将不同供应商的省市区字段归一成搜索范围；直辖市以省字段作为城市。 */
function normalizedArea(parts: { province?: string; city?: string; district?: string }) {
  const province = word(parts.province),
    cityName = word(parts.city),
    districtName = word(parts.district);
  const municipality = [province, cityName]
    .map((name) => name.match(/^(北京|天津|上海|重庆)市?$/u)?.[1])
    .find(Boolean);
  if (municipality) {
    const district = [districtName, cityName].find(
      (name) => name && !/^(?:北京|天津|上海|重庆)市?$/u.test(name) && /(?:区|县|旗|市)$/u.test(name),
    );
    return {
      city: municipality + "市",
      ...(district ? { district } : {}),
      ...(province ? { province } : {}),
    };
  }
  const city = cityName && !/(?:区|县|旗)$/u.test(cityName) ? cityName : "";
  const district =
    districtName && !/(?:街道|镇|乡|社区)$/u.test(districtName) && /(?:区|县|旗|市)$/u.test(districtName)
      ? districtName
      : "";
  if (!city && !district) return;
  return {
    city,
    ...(district ? { district } : {}),
    ...(province ? { province } : {}),
  };
}

/** 使用高德或腾讯逆地理编码，输入须先由 WGS84 转成 GCJ-02。 */
async function domesticReverseArea(provider: Provider, at: Coordinates, signal: AbortSignal) {
  const info = await administrativeAddress(provider, wgs84ToGcj02(at.lat, at.lng), signal);
  return normalizedArea({
    province: word(info.province),
    city: word(info.city),
    district: word(info.district),
  });
}

/** 使用 Photon 反查坐标附近的行政区；街道级 district 不作为区县搜索范围。 */
async function photonReverseArea(provider: Provider, at: Coordinates, signal: AbortSignal) {
  const data = await getOpenMap(
    buildUrl(provider.endpoint + "/reverse", {
      lat: String(at.lat),
      lon: String(at.lng),
      limit: "5",
    }),
    signal,
  );
  if (!Array.isArray(data.features)) throw new Error("行政区服务响应有误");
  for (const feature of data.features.map(object)) {
    const p = object(feature.properties);
    const area = normalizedArea({
      province: word(p.state),
      city: word(p.city),
      district: word(p.county) || word(p.district),
    });
    if (area) return area;
  }
}

/** 根据设备 WGS84 坐标反查搜索城市和区县，供没有百度城市反查的备用地图复用。 */
export async function reverseSearchArea(at: Coordinates, signal: AbortSignal) {
  return (
    (await firstMapResult(searchProviders(), signal, async (provider) =>
      provider.source === "osm"
        ? photonReverseArea(provider, at, signal)
        : domesticReverseArea(provider, at, signal),
    )) ?? null
  );
}

export async function regionContainsFocus(region: SearchRegion, wgs: Coordinates, signal: AbortSignal) {
  if (region.bbox) return containsPosition(region.bbox, wgs);
  const at = wgs84ToGcj02(wgs.lat, wgs.lng);
  const domestic = searchProviders().filter((p) => p.source !== "osm");
  if (!domestic.length) return false;
  return (
    (await firstMapResult(domestic, signal, async (provider) => {
      const info = await administrativeAddress(provider, at, signal);
      const city = word(info.city) || word(info.province);
      if (!city) return;
      return (
        sameArea(city, region.city) && (!region.district || sameArea(word(info.district), region.district))
      );
    })) ?? false
  );
}
