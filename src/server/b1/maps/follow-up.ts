/** 对已核实的回执继续调查。按供应方原始 ID 读取详情，按起点到店方向比较路网。 */
import type { B1MapPlace, B1MapPoint, B1MapResult, MapReference } from "@/domain/b1/map-investigation";
import { configuredProviders, mapReceipt } from "../map-investigation";

export interface ReferencedPlace { reference: MapReference; place: B1MapPlace }
export type WalkingOrigin = {name: string} | ReferencedPlace;

export async function investigatePlaceDetails(items: ReferencedPlace[], signal?: AbortSignal) {
  const providers = configuredProviders();
  const result = mapReceipt("地点详情核对");
  result.details = [];
  const sources = new Set<string>();
  let found = 0;
  for (const {reference, place} of items) {
    const provider = providers.find(p => p.source === reference.source);
    let reason = "此环境未启用该地点的原始地图来源。";
    if (provider) {
      try {
        const detail = await provider.detail(reference.id, signal, place);
        if (detail) {
          result.details.push({...detail, name: detail.name || place.name});
          sources.add(provider.source);
          found++;
          continue;
        }
        reason = "供应方本次未返回该原始 ID 的地点详情。";
      } catch {
        signal?.throwIfAborted();
        reason = "地点详情服务暂不可用或当前密钥无此权限。";
      }
    }
    result.details.push({reference, name: place.name, limitations: [reason]});
  }
  result.source = [...sources].join("、");
  result.status = found === 0 ? "unavailable" : found < items.length ? "partial" : "ready";
  result.notes.push("评分、人均与营业时间仅表示对应地图本次返回的字段。评价正文需商户授权的评价资料。");
  return result;
}

export async function investigateWalks(base: B1MapResult, origins: WalkingOrigin[], city: string, signal?: AbortSignal) {
  const result: B1MapResult = {...base, label: "多起点步行比较"};
  if (!base.center) return result;
  const destination = base.center;
  const providers = configuredProviders();
  const walks = origins.map(origin => ({
    origin: "name" in origin ? origin.name : origin.place.name,
    note: "尚未核实起点，请补充具体门牌或已返回的地点 ID。",
  })) as NonNullable<B1MapResult["walks"]>;
  result.walks = walks;
  const points = new Map<number, B1MapPoint>();
  for (const [i, origin] of origins.entries()) {
    if ("place" in origin) { points.set(i, origin.place); continue; }
    for (const provider of providers) {
      try {
        const point = await provider.geocode(origin.name, city, signal);
        if (point) { points.set(i, point); break; }
      } catch { signal?.throwIfAborted(); }
    }
  }
  for (const [i] of points) walks[i].note = "本次未取得此起点到店的可用步行路线。";
  const routeProviders = [...providers].sort((a,b) => Number(!!b.walkingMatrix) - Number(!!a.walkingMatrix));
  for (const provider of routeProviders) {
    const pending = [...points].filter(([i]) => walks[i].durationSeconds === undefined);
    if (!pending.length) break;
    let matrix;
    if (provider.walkingMatrix) {
      try {matrix = await provider.walkingMatrix(pending.map(([,p]) => p), destination, signal);}
      catch {signal?.throwIfAborted();}
    }
    for (const [j, [i, point]] of pending.entries()) {
      try {
        const path = matrix?.[j] ?? await provider.walk(point, destination, signal);
        if (path) walks[i] = {origin: walks[i].origin, distanceMeters: path.distanceMeters,
          durationSeconds: path.durationSeconds, source: path.source};
      } catch {signal?.throwIfAborted();}
    }
  }
  const sources = walks.flatMap(w => w.source ? [w.source] : []);
  result.status = sources.length === 0 ? "unavailable" : sources.length < walks.length ? "partial" : "ready";
  result.source = [...new Set(sources)].join("、") || base.source;
  result.notes = ["步行距离与耗时来自各起点到店的路线，请按实际出入口核对。未取得路网数据的起点单列。"];
  return result;
}
