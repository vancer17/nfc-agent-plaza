/** 低频人工调查使用 Photon 与 OSRM 的步行图。可通过服务端配置改用自建实例。 */
import { setTimeout as delay } from "node:timers/promises";
import type { B1MapPoint, B1MapPlace } from "@/domain/b1/map-investigation";
import { pinToWgs84 } from "@/domain/shop-map";
import { getServerRuntimeConfig } from "@/config/runtime";
import { wgs84ToGcj02 } from "../../../../third-party/site-selection/geo";
import {
  buildUrl,
  distance,
  getJson,
  list,
  object,
  place,
  point,
  route,
  word,
  type Coordinates,
  type MapProvider,
} from "./providers";

const source = "OpenStreetMap";
const publicPhoton = "https://photon.komoot.io";
const publicFoot = "https://routing.openstreetmap.de/routed-foot";
const nextSlot = new Map<string, number>();
const cache = new Map<string, { expires: number; data: Record<string, unknown> }>();

/** 对公共服务按主机限速；仅保存短期的公开地理响应，最多 128 个条目。 */
export async function getOpenMap(url: URL, signal?: AbortSignal) {
  const key = url.href,
    now = Date.now();
  const hit = cache.get(key);
  if (hit && hit.expires > now) return hit.data;
  const slot = Math.max(now, nextSlot.get(url.host) ?? 0);
  if (slot - now > 4500) throw new Error("地图服务正在处理其他调查，请稍后再试");
  nextSlot.set(url.host, slot + 1100);
  if (slot > now) await delay(slot - now, undefined, { signal });
  const data = await getJson(url, signal);
  if (cache.size >= 128) cache.delete(cache.keys().next().value as string);
  cache.set(key, { expires: Date.now() + 300000, data });
  return data;
}

function wgs(p: Coordinates): Coordinates {
  return pinToWgs84({...p, crs:"gcj02"});
}
function parseFeature(value: unknown) {
  const feature = object(value),
    p = object(feature.properties),
    coords = list(object(feature.geometry).coordinates),
    at = point(coords[0], coords[1]);
  if (!at) return;
  const name = word(p.name) || [word(p.street), word(p.housenumber)].filter(Boolean).join(" ");
  if (!name || !p.osm_id || !p.osm_type) return;
  const address = [p.city, p.district, p.street, p.housenumber].map(word).filter(Boolean).join(" ");
  return {
    name,
    address,
    at: wgs84ToGcj02(at.lat, at.lng),
    id: String(p.osm_type) + String(p.osm_id),
    properties: p,
  };
}

function compact(value: string) {
  return value.toLowerCase().replace(/[\s,，（）()、]+/g, "");
}

function localityMatches(properties: Record<string, unknown>, scope: string): boolean {
  if (!scope) return true;
  const requested = compact(scope);
  const areas = [
    properties.city,
    properties.state,
    properties.county,
    properties.district,
    properties.locality,
  ]
    .map(word)
    .filter(Boolean)
    .map(compact);
  const municipality = requested.match(/(?:^|省)([^省市]+?)市/)?.[1];
  if (municipality && !areas.some((area) => area === municipality || area === municipality + "市"))
    return false;
  if (
    !municipality &&
    !areas.some((area) => {
      const base = area.replace(/(?:特别行政区|自治区|[市省])$/, "");
      return base && (requested === base || requested.startsWith(base));
    })
  )
    return false;
  // Photon 可能仅提供街道级 district。存在区县信息时才校验具体区县。
  const requestedDistrict = requested.match(/(?:^|市)([^市省]+[区县])$/)?.[1];
  const districts = areas.filter((a) => /[区县]$/.test(a) && !/(自治区|特别行政区)$/.test(a));
  return !requestedDistrict || !districts.length || districts.includes(requestedDistrict);
}

function geocodeQueries(address: string, city: string): string[] {
  const candidate = address.trim();
  const administrative = city.replace(/([省市区县])(?=.)/g, "$1 ").trim();
  const prefixes = [city, ...administrative.split(/\s+/)].map((s) => s.trim()).filter(Boolean);
  let name = candidate;
  for (const part of prefixes) {
    if (name.startsWith(part)) name = name.slice(part.length).trim();
    if (name.endsWith(part)) name = name.slice(0, -part.length).trim();
  }
  return [
    ...new Set([
      candidate,
      ...(name && name !== candidate ? [name] : []),
      ...(administrative ? [administrative + " " + (name || candidate)] : []),
    ]),
  ];
}

function matchesFeature(
  address: string,
  feature: NonNullable<ReturnType<typeof parseFeature>>,
  names: string[],
): boolean {
  const text = compact(address),
    title = compact(feature.name);
  if (names.some((name) => compact(name) === title)) return true;
  const street = compact(word(feature.properties.street));
  const number = compact(word(feature.properties.housenumber));
  if (!street || !number) return false;
  // 避免把同一路名上其他号码或邻近地标误当作指定门店。
  const streetIndex = text.indexOf(street);
  if (streetIndex < 0) return false;
  const remainder = text.slice(streetIndex + street.length).replace(/^街道/, "");
  const inputNumber = remainder.match(/^(\d+[a-z]?)(?:号|弄)?/i)?.[1];
  return (
    inputNumber === number &&
    (!title || text.endsWith(title) || remainder.replace(/^(\d+[a-z]?)(号|弄)?/i, "") === "")
  );
}

/** 可直接按 OSM 标准标签查询的常见业态；其余词使用地名原文检索。 */
const tagSets: Record<string, string[]> = {
  咖啡: ["amenity:cafe"],
  咖啡店: ["amenity:cafe"],
  咖啡馆: ["amenity:cafe"],
  餐饮: ["amenity:restaurant", "amenity:fast_food", "amenity:cafe", "amenity:food_court"],
  餐厅: ["amenity:restaurant"],
  餐馆: ["amenity:restaurant"],
  快餐: ["amenity:fast_food"],
  便利店: ["shop:convenience"],
  超市: ["shop:supermarket"],
  药店: ["amenity:pharmacy"],
  面包店: ["shop:bakery"],
  酒店: ["tourism:hotel"],
  停车场: ["amenity:parking"],
  公交站: ["highway:bus_stop"],
  写字楼: ["building:office", "office"],
  商场: ["shop:mall"],
};

export function openStreetMapProvider(): MapProvider {
  const maps = getServerRuntimeConfig().maps;
  const photon = (maps.photonUrl || publicPhoton).replace(/\/+$/, "");
  const foot = (
    maps.osrmFootUrl || (maps.osmDemoRouting ? publicFoot : "")
  ).replace(/\/+$/, "");
  return {
    source,
    async geocode(address, city, signal, report) {
      const queries = geocodeQueries(address, city);
      const names = [address, ...queries.slice(1).filter((q) => !q.includes(" "))];
      for (const q of queries) {
        const url = buildUrl(photon + "/api/", { q, limit: "8", countrycode: "cn" });
        const data = await getOpenMap(url, signal);
        if (!Array.isArray(data.features)) throw new Error("地址服务响应不完整");
        const hits = data.features
          .map(parseFeature)
          .filter((x) => x !== undefined)
          .filter((x) => {
            const p = x.properties;
            if (
              ["city", "state", "country", "district", "county", "locality", "street"].includes(
                word(p.type),
              ) ||
              word(p.osm_key) === "boundary"
            )
              return false;
            return localityMatches(p, city) && matchesFeature(address, x, names);
          });
        const first = hits[0];
        if (!first) continue;
        if (hits.some((x) => distance(first.at, x.at) > 100)) { report?.("ambiguous"); return; }
        return { name: first.name, ...first.at };
      }
      return undefined;
    },
    async detail(id, signal) {
      const parts = /^(n(?:ode)?|w(?:ay)?|r(?:elation)?)([1-9][0-9]{0,16})$/i.exec(id);
      if (!parts) return;
      const type = { n: "node", w: "way", r: "relation" }[parts[1][0].toLowerCase()];
      const data = await getOpenMap(new URL("https://api.openstreetmap.org/api/0.6/" + type + "/" + parts[2] + ".json"), signal);
      const element = list(data.elements).map(object).find(row => row.type === type && String(row.id) === parts[2]);
      if (!element) return;
      const tags = object(element.tags);
      return {reference: {source, id}, name: word(tags["name:zh"]) || word(tags.name),
        address: word(tags["addr:full"]) || [tags["addr:street"], tags["addr:housenumber"]].map(word).filter(Boolean).join(" ") || undefined,
        category: [tags.amenity || tags.shop || tags.tourism || tags.building, tags.cuisine].map(word).filter(Boolean).join(" · ") || undefined,
        openingHours: word(tags.opening_hours) || undefined, limitations: ["OSM 标签由社区维护，本来源不提供用户评分、消费统计和评价正文。"]};
    },
    async nearby(center, keyword, radius, signal) {
      const c = wgs(center),
        tags = tagSets[keyword],
        limit = 30;
      const url = buildUrl(photon + (tags ? "/reverse" : "/api/"), {
        lat: String(c.lat),
        lon: String(c.lng),
        limit: String(limit),
      });
      if (tags) {
        url.searchParams.set("radius", String(radius / 1000));
        for (const tag of tags) url.searchParams.append("osm_tag", tag);
      } else {
        const dLat = radius / 109000,
          dLng = dLat / Math.max(0.05, Math.cos((c.lat * Math.PI) / 180));
        url.searchParams.set("q", keyword);
        url.searchParams.set("bbox", [c.lng - dLng, c.lat - dLat, c.lng + dLng, c.lat + dLat].join(","));
      }
      const data = await getOpenMap(url, signal);
      if (!Array.isArray(data.features)) throw new Error("地点服务响应不完整");
      const places: B1MapPlace[] = [];
      for (const raw of data.features) {
        const f = parseFeature(raw);
        if (!f || distance(f.at, center) > radius) continue;
        places.push(place(source, f.id, f.name, f.at, f.address, center));
      }
      return { raw: data.features.length, places, limited: data.features.length >= limit };
    },
    async walk(origin: B1MapPoint, destination: B1MapPoint, signal) {
      if (!foot) throw new Error("未配置步行路网服务");
      const coords = [origin, destination]
        .map((p) => {
          const a = wgs(p);
          return a.lng.toFixed(6) + "," + a.lat.toFixed(6);
        })
        .join(";");
      // OSRM 实际步行 profile 由部署在 routed-foot 的路网决定。
      const data = await getOpenMap(
        buildUrl(foot + "/route/v1/driving/" + coords, {
          geometries: "geojson",
          overview: "simplified",
          steps: "false",
          generate_hints: "false",
        }),
        signal,
      );
      if (data.code !== "Ok") return;
      const path = object(list(data.routes)[0]),
        geometry = list(object(path.geometry).coordinates);
      const points: [number, number][] = [];
      for (const row of geometry) {
        const coords = list(row),
          xy = point(coords[0], coords[1]);
        if (xy) {
          const p = wgs84ToGcj02(xy.lat, xy.lng);
          points.push([p.lng, p.lat]);
        }
      }
      return route(origin, destination, "OpenStreetMap · OSRM 步行", path.distance, path.duration, points);
    },
  };
}
