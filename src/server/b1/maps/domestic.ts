/** 高德 / 腾讯 Web 服务。路线长度与耗时均取自供应商步行引擎。 */
import { setTimeout as sleep } from "node:timers/promises";
import { walkingBatches } from "../../../../third-party/site-selection/walking-matrix";
import type { B1MapPlace, B1MapPoint } from "@/domain/b1/map-investigation";
import {
  buildUrl,
  getJson,
  list,
  number,
  object,
  place,
  point,
  route,
  word,
  type GeocodeIssue,
  type Coordinates,
  type MapProvider,
  type Nearby,
  type NearbyQuery,
} from "./providers";

const amap = "高德地图",
  tencent = "腾讯地图";
const coord = (p: Coordinates) => p.lng.toFixed(6) + "," + p.lat.toFixed(6);
const reversed = (p: Coordinates) => p.lat.toFixed(6) + "," + p.lng.toFixed(6);

function pair(value: unknown): Coordinates | undefined {
  const parts = word(value).split(",");
  return parts.length === 2 ? point(parts[0], parts[1]) : undefined;
}
class ProviderFailure extends Error {
  constructor(readonly code: string) { super("地图服务未返回有效数据"); }
}

/** 按配置选择国内地图，地点查询和详情复用同一来源的编号。 */
export function createDomesticProvider(provider: "amap" | "tencent", key: string): MapProvider {
  const isAmap = provider === "amap";
  const source = isAmap ? amap : tencent;
  async function query(path: string, params: Record<string, string>, signal?: AbortSignal) {
    const data = await getJson(
      buildUrl((isAmap ? "https://restapi.amap.com" : "https://apis.map.qq.com") + path, {
        ...params,
        key,
      }),
      signal,
    );
    if (isAmap ? data.status !== "1" : data.status !== 0) {
      throw new ProviderFailure(String(isAmap ? data.infocode : data.status));
    }
    return data;
  }
  async function geocode(
    address: string,
    city: string,
    signal?: AbortSignal,
    report?: (code: GeocodeIssue) => void,
  ): Promise<B1MapPoint | undefined> {
    if (isAmap) {
      const data = await query("/v3/geocode/geo", { address, city }, signal);
      const rows = list(data.geocodes);
      if (rows.length !== 1) { report?.(rows.length ? "ambiguous" : "no_match"); return; }
      const row = object(rows[0]),
        at = pair(row.location),
        level = word(row.level);
      if (!at) return;
      if (!level || /^(国家|省|市|区县|乡镇|街道|乡镇街道|道路|未知)$/.test(level)) {
        report?.("coarse"); return;
      }
      return { ...at, name: word(row.formatted_address) || address };
    }
    const data = await query("/ws/geocoder/v1/", { address, region: city }, signal);
    const row = object(data.result),
      loc = object(row.location),
      at = point(loc.lng, loc.lat);
    if (!at) return;
    if ((number(row.level) ?? 0) < 9) { report?.("coarse"); return; }
    return { ...at, name: word(row.title) || address };
  }
  return {
    source,
    geocode,
    async detail(id, signal, knownPlace) {
      let rows: unknown[];
      const limitations: string[] = [];
      if (isAmap) {
        const data = await query("/v5/place/detail", { id, show_fields: "business" }, signal);
        rows = list(data.pois);
      } else {
        rows = list((await query("/ws/place/v1/detail", { id }, signal)).data);
        const basic = rows.map(object).find(row => word(row.id) === id);
        // Tencent's official map assistant requests get_rich on *search*. Accept enrichment only for the same original ID.
        if (knownPlace && basic && [basic.star_level, basic.avg_price, basic.opening_hours].some(v => !v)) {
          try {
            const data = await query("/ws/place/v1/search", {keyword: knownPlace.name,
              boundary: "nearby(" + reversed(knownPlace) + ",100,0)", page_size: "10", page_index: "1",
              get_rich: "1", added_fields: "star_level,avg_price,opening_hours"}, signal);
            const rich = list(data.data).map(object).find(row => word(row.id) === id);
            if (rich) rows = [{...basic, star_level: rich.star_level ?? basic.star_level,
              avg_price: rich.avg_price ?? basic.avg_price, opening_hours: rich.opening_hours ?? basic.opening_hours}];
          } catch (error) {
            signal?.throwIfAborted();
            limitations.push(error instanceof ProviderFailure && error.code === "113"
              ? "当前腾讯 Key 仅返回基础地点详情。" : "腾讯扩展字段查询未完成。");
          }
        }
      }
      const row = rows.map(object).find(row => word(row.id) === id);
      if (!row) return;
      const business = isAmap ? object(row.business) : row;
      const category = word(isAmap ? row.type : row.category) || undefined;
      const openingHours = word(isAmap ? business.opentime_week : business.opening_hours) ||
        (isAmap ? word(business.opentime_today) : "") || undefined;
      const ratingValue = number(isAmap ? business.rating : business.star_level);
      const rating = ratingValue && ratingValue > 0 && ratingValue <= 5 ? ratingValue : undefined;
      const price = number(isAmap ? business.cost : business.avg_price);
      const averagePrice = price && price > 0 ? price : undefined;
      if (!rating || !averagePrice || !openingHours) limitations.push("部分评分、人均消费或营业时间未经本次回执提供。");
      return {reference: {source, id}, name: word(isAmap ? row.name : row.title), address: word(row.address) || undefined,
        category, openingHours, rating, averagePrice, limitations};
    },
    ...(!isAmap ? {async walkingMatrix(origins: B1MapPoint[], destination: B1MapPoint, signal?: AbortSignal) {
      return walkingBatches(origins, async chunk => {
        const data = await query("/ws/distance/v1/matrix", {
          mode: "walking", from: chunk.map(reversed).join(";"), to: reversed(destination),
        }, signal);
        const rows = list(object(data.result).rows);
        return chunk.map((origin, index) => {
          const element = object(list(object(rows[index]).elements)[0]);
          if (element.status !== undefined && number(element.status) !== 0) return undefined;
          return route(origin, destination, source, element.distance, element.duration, []);
        });
      }, e => e instanceof ProviderFailure && e.code === "120", () => sleep(1050,undefined,{signal}));
    }} : {}),
    /** 概览使用逆地址解析附带的附近地点，不指定行业。带关键词时使用定向周边搜索。 */
    async nearby(center: B1MapPoint, { keyword }: NearbyQuery, radius: number, signal?: AbortSignal): Promise<Nearby> {
      let rows: unknown;
      let limited = false;
      if (!keyword) {
        if (isAmap) {
          if (radius > 3000) throw new Error("该范围超出高德逆地址解析支持的半径");
          const data = await query("/v3/geocode/regeo", {
            location: coord(center), radius: String(radius), extensions: "all",
          }, signal);
          rows = object(data.regeocode).pois;
        } else {
          const data = await query("/ws/geocoder/v1/", {
            location: reversed(center), get_poi: "1", poi_options: "radius=" + radius + ";policy=1",
          }, signal);
          rows = object(data.result).pois;
        }
      } else {
        if (!isAmap && (radius > 1000 || Buffer.byteLength(keyword) > 96))
          throw new Error("该范围或关键词超出腾讯周边服务支持范围");
        const size = isAmap ? 25 : 20;
        const data = isAmap
          ? await query("/v5/place/around", {
              location: coord(center), keywords: keyword, radius: String(radius), sortrule: "distance",
              page_size: String(size), page_num: "1", show_fields: "indoor",
            }, signal)
          : await query("/ws/place/v1/search", {
              keyword, boundary: "nearby(" + reversed(center) + "," + radius + ",0)",
              orderby: "_distance", page_size: String(size), page_index: "1",
            }, signal);
        rows = isAmap ? data.pois : data.data;
        limited = Array.isArray(rows) && (rows.length >= size || (number(data.count) ?? 0) > rows.length);
      }
      if (!Array.isArray(rows)) throw new Error("周边检索数据不完整");
      const places: B1MapPlace[] = [];
      for (const row of rows.map(object)) {
        const location = object(row.location);
        const at = isAmap ? pair(row.location) : point(location.lng, location.lat);
        const id = word(row.id),
          name = word(isAmap ? row.name : row.title);
        if (!name || !id || !at) continue;
        const indoor = object(row.indoor);
        const floor = word(indoor.truefloor) || word(indoor.floor) || word(object(row.indoor_data).floor);
        const record = place(source, id, name, at, word(row.address), center, floor);
        const category = word(isAmap ? row.type : row.category);
        if (category) record.category = category;
        places.push(record);
      }
      return { raw: rows.length, places, limited };
    },
    async walk(origin, destination, signal) {
      if (isAmap) {
        const data = await query(
          "/v5/direction/walking",
          { origin: coord(origin), destination: coord(destination), show_fields: "cost,polyline" },
          signal,
        );
        const path = object(list(object(data.route).paths)[0]);
        const coords: [number, number][] = [];
        for (const step of list(path.steps).map(object)) {
          for (const str of wordPolyline(step.polyline).split(";")) {
            const xy = pair(str);
            if (xy) coords.push([xy.lng, xy.lat]);
          }
        }
        return route(origin, destination, source, path.distance, object(path.cost).duration, coords);
      }
      const data = await query(
        "/ws/direction/v1/walking/",
        { from: reversed(origin), to: reversed(destination) },
        signal,
      );
      const path = object(list(object(data.result).routes)[0]);
      const values = list(path.polyline).map(number);
      const coords: [number, number][] = [];
      let lat = values[0],
        lng = values[1];
      if (lat !== undefined && lng !== undefined && point(lng, lat)) {
        coords.push([lng, lat]);
        for (let i = 2; i + 1 < values.length; i += 2) {
          const deltaLat = values[i],
            deltaLng = values[i + 1];
          if (deltaLat === undefined || deltaLng === undefined) break;
          lat += deltaLat / 1e6;
          lng += deltaLng / 1e6;
          if (!point(lng, lat)) break;
          coords.push([lng, lat]);
        }
      }
      const minutes = number(path.duration);
      return route(
        origin,
        destination,
        source,
        path.distance,
        minutes === undefined ? undefined : minutes * 60,
        coords,
      );
    },
  };
}
function wordPolyline(value: unknown): string {
  return typeof value === "string" ? value : "";
}
