/** B1 百度地图 Web 服务。仅处理本轮授权的地址、入口和地点编号，所有坐标统一为 GCJ-02。 */
import "server-only";
import { baiduMapSource as source, type B1MapPlace, type B1MapPoint, type B1MapRoute, type B1PlaceDetail } from "@/domain/b1/map-investigation";
import { getBaiduJson } from "./baidu-request";
import {
  buildUrl, list, number, object, place, point, route, word,
  type Coordinates, type GeocodeIssue, type MapProvider, type Nearby, type NearbyQuery,
} from "./providers";

/** 地点检索只取首批，服务端单页最多 20 条。 */
const pageSize = 20;

/** 百度请求参数采用纬度在前的坐标对，路线返回的折线顺序相反。 */
function coordinates(at: Coordinates): string {
  return at.lat + "," + at.lng;
}

/** 解析百度地图的地点分类，优先保留供应方更细的原始标签。 */
function category(info: Record<string, unknown>): string | undefined {
  return word(info.classified_poi_tag) || word(info.tag) || word(info.poiType) || undefined;
}

/** 合并各路段的完整折线。缺失路段时只保留路网距离和用时，避免画出虚构的连线。 */
function walkingPath(steps: unknown): [number, number][] {
  const path: [number, number][] = [];
  for (const step of list(steps)) {
    const line = object(step).path;
    if (typeof line !== "string" || !line) return [];
    for (const pair of line.split(";")) {
      if (!pair) continue;
      const [lng, lat] = pair.split(",");
      const at = point(lng, lat);
      if (!at) return [];
      const previous = path.at(-1);
      if (!previous || previous[0] !== at.lng || previous[1] !== at.lat) path.push([at.lng, at.lat]);
    }
  }
  return path;
}

/** 用独立的服务端 AK 查询百度地图，只把 B1 需要的结构化字段交给会话。 */
export function baiduMapProvider(ak: string): MapProvider {
  /** 百度权限或配额错误也可能返回 HTTP 200，必须区分调用失败和有效空结果。 */
  async function query(path: string, params: Record<string, string>, signal?: AbortSignal): Promise<Record<string, unknown>> {
    const url = buildUrl("https://api.map.baidu.com" + path, { output: "json", ret_coordtype: "gcj02ll", ...params, ak });
    const data = await getBaiduJson(url, signal);
    if (number(data.status) !== 0) throw new Error("百度地图服务暂未返回有效数据");
    return data;
  }

  return {
    source,
    /** 仅接受精确地址打点，无法定位或只定位到道路、行政区时交回上层补充位置。 */
    async geocode(
      address: string, city: string, signal?: AbortSignal, report?: (code: GeocodeIssue) => void,
    ): Promise<B1MapPoint | undefined> {
      const data = await query("/geocoding/v3/", { address, city }, signal);
      const result = object(data.result);
      const location = object(result.location);
      const at = point(location.lng, location.lat);
      if (!at) {
        report?.("no_match");
        return;
      }
      if (number(result.precise) !== 1 || /^(UNKNOWN|国家|省|城市|区县|乡镇|村庄|道路|商圈)$/.test(word(result.level))) {
        report?.("coarse");
        return;
      }
      return { ...at, name: address };
    },

    /** 概览不限定行业。定向查询严格限制半径，保留真实 UID 和本地计算的直线距离。 */
    async nearby(center: B1MapPoint, { keyword }: NearbyQuery, radius: number, signal?: AbortSignal): Promise<Nearby> {
      const area = { location: coordinates(center), radius: String(radius) };
      let rows: unknown;
      let limited = false;
      if (keyword) {
        const data = await query("/place/v3/around", {
          ...area, query: keyword, coord_type: "2", radius_limit: "true", scope: "2",
          page_size: String(pageSize), page_num: "0",
        }, signal);
        rows = data.results;
        limited = Array.isArray(rows) && (rows.length >= pageSize || (number(data.total) ?? 0) > rows.length);
      } else {
        // 更大的半径会被百度静默截到 3000 米，不能把截断后的结果当成原范围。
        if (radius > 3000) throw new Error("该范围超出百度周边概览支持的半径");
        const data = await query("/reverse_geocoding/v3/", {
          ...area, coordtype: "gcj02ll", extensions_poi: "1", entire_poi: "1", sort_strategy: "default",
        }, signal);
        rows = object(data.result).pois;
      }
      if (!Array.isArray(rows)) throw new Error("百度周边检索数据不完整");
      const places: B1MapPlace[] = [];
      for (const raw of rows) {
        const row = object(raw);
        const location = object(keyword ? row.location : row.point);
        const at = keyword ? point(location.lng, location.lat) : point(location.x, location.y);
        const id = word(row.uid), name = word(row.name);
        if (!id || !name || !at) continue;
        const record = place(source, id, name, at, word(keyword ? row.address : row.addr), center);
        record.category = category(keyword ? object(row.detail_info) : row);
        places.push(record);
      }
      if (rows.length && !places.length) throw new Error("百度周边检索未返回可核验的地点记录");
      return { raw: rows.length, places, limited };
    },

    /** 只接收原始 UID 匹配的详情。通用价格不具备人均消费口径。 */
    async detail(id: string, signal?: AbortSignal): Promise<B1PlaceDetail | undefined> {
      const data = await query("/place/v3/detail", { uid: id, scope: "2" }, signal);
      for (const raw of list(data.results)) {
        const row = object(raw);
        if (word(row.uid) !== id) continue;
        const info = object(row.detail_info);
        const rating = number(info.overall_rating);
        return {
          reference: { source, id }, name: word(row.name), address: word(row.address) || undefined,
          category: category(info), openingHours: word(info.shop_hours) || undefined,
          rating: rating !== undefined && rating > 0 && rating <= 5 ? rating : undefined,
          limitations: ["百度地点详情未提供明确的人均消费口径。"],
        };
      }
    },

    /** 步行接口使用 gcj02 参数值，返回的总距离和总耗时分别以米和秒为单位。 */
    async walk(origin: B1MapPoint, destination: B1MapPoint, signal?: AbortSignal): Promise<B1MapRoute | undefined> {
      const data = await query("/direction/v2/walking", {
        origin: coordinates(origin), destination: coordinates(destination), coord_type: "gcj02", ret_coordtype: "gcj02",
      }, signal);
      const first = object(list(object(data.result).routes)[0]);
      return route(origin, destination, source, first.distance, first.duration, walkingPath(first.steps));
    },
  };
}
