/** B1 现场调查工具。只使用本轮实际授予的来源，模型回执与商户可回查的证据分开返回。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { businessTimestamp } from "@/domain/b1/evidence";
import { executionLimits } from "@/domain/b1/execution";
import { mapEvidenceForHistory, type B1MapRequest, type B1MapResult } from "@/domain/b1/map-investigation";
import { ShopError } from "@/server/shops/http";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";
import { contextSchema } from "./chat-input";
import { writeChat, type Run } from "./chat-store";
import { mapForShop, mapLocation, mapProvenance } from "./field-investigation";
import { isGroupScope } from "./group-scope";
import { defaultMapRadiusMeters, investigateMap, mapRequestSchema } from "./map-investigation";
import { investigatePlaceDetails, investigateWalks, type ReferencedPlace, type WalkingOrigin } from "./maps/follow-up";
import { reviewSamples, reviewsSchema } from "./reviews";
import type { FieldResult } from "./run-field-store";
import { readFileMeta, type readOriginal } from "./run-materials";
import { authorizedRun } from "./run-snapshot";

export { reviewsSchema };
export type { FieldResult };

/** 地图工具不收坐标和店铺标识，用户位置与正式入口由服务端解析。 */
export const locateSchema = z.strictObject({
  address: mapRequestSchema.shape.address.describe("默认使用已确认的门店位置。另指定终点时照抄经营者提供的地名或本轮地点回执，不能补写门牌。"),
  city: mapRequestSchema.shape.city.describe("仅使用门店资料、经营者原话或本轮地点回执明确给出的城市。"),
});
/** 周边概览不接收检索词，直接按授权中心点与半径查找地图记录。 */
export const discoverSchema = locateSchema.extend({
  radiusMeters: mapRequestSchema.shape.radiusMeters.describe("搜索半径，单位为米，默认 " + defaultMapRadiusMeters + " 米。"),
});
/** 定向周边检索必须带有明确的目标。 */
export const areaSchema = discoverSchema.extend({
  keyword: mapRequestSchema.shape.keyword.unwrap().describe("要查找的地点关键词。"),
});
/** OpenStreetMap 的地点名称与原生分类是两种独立检索条件。 */
export const categorySchema = areaSchema.extend({
  keyword: areaSchema.shape.keyword.describe("供店主阅读的本次检索类别。"),
  osmTags: mapRequestSchema.shape.osmTags.unwrap().describe("该类别对应的 OpenStreetMap 主标签，格式为 key 或 key:value，同类多标签取并集。"),
});
const reference = z.strictObject({ source: z.string().trim().min(1).max(80), id: z.string().trim().min(1).max(160) });
/** 只允许由同轮地图回执提供的供应商及原始编号。 */
export const placeSchema = z.strictObject({ refs: z.array(reference).min(1).max(5) });
/** 起点是经营者原话或真实地点引用，终点默认使用当前门店。 */
export const walkSchema = locateSchema.extend({
  origins: z.array(z.union([reference, z.strictObject({ name: z.string().trim().min(1).max(200) })])).min(1).max(5),
});

/** 从各自工具的输入契约推导已校验的分派参数。 */
export type FieldTool =
  | { kind: "locate"; input: z.infer<typeof locateSchema> }
  | { kind: "area"; input: z.infer<typeof areaSchema> | z.infer<typeof categorySchema> | (z.infer<typeof discoverSchema> & { discover: true }) }
  | { kind: "place"; input: z.infer<typeof placeSchema> }
  | { kind: "walk"; input: z.infer<typeof walkSchema> }
  | { kind: "reviews"; input: z.infer<typeof reviewsSchema> };

/** 仅地图工具可以核验门店位置，评价资料不参与地点查询。 */
type MapTool = Exclude<FieldTool, { kind: "reviews" }>;

/** 地图端只消费本轮已核验的目的地、起点或地点引用。 */
type MapQuery = { places: ReferencedPlace[] } | { request: B1MapRequest; origins?: WalkingOrigin[] };

/** 在名称与坐标实际进入查询时登记来源，地图请求和后续工具调用均受这次绑定约束。 */
async function investigate(
  token: string, tool: MapTool, input: z.infer<typeof contextSchema>,
  signal: AbortSignal,
): Promise<B1MapResult> {
  if (input.evidenceScope !== "store") throw new ShopError(403, "仅使用选中资料时无法访问地图。");
  const query = writeChat(
    /** 只读取同轮地点回执，不把旧结论、照片文字或任意附件当成地址授权。 */
    (db: DatabaseSync): MapQuery => {
      const run = authorizedRun(db, token);
      const evidence: B1MapResult[] = [];
      for (const row of db.prepare("SELECT payload FROM b1_run_evidence WHERE run=? AND json_extract(payload,'$.kind')='map'").iterate(run.id)) {
        evidence.push(JSON.parse(String(row.payload)));
      }
      const messages = [input.message, input.original ?? ""];
      for (const reply of input.responses ?? []) messages.push(reply.text);
      const location = mapLocation(db, run.owner, run.scope, input.location);
      const { validateNames, findPlace } = mapProvenance(location, messages, evidence);
      if (tool.kind === "place") return { places: tool.input.refs.map(findPlace) };
      const { address, city } = tool.input;
      const names = [address, city];
      const origins: WalkingOrigin[] = [];
      if (tool.kind === "walk") for (const origin of tool.input.origins) {
        if ("name" in origin) names.push(origin.name);
        origins.push("name" in origin ? origin : findPlace(origin));
      }
      const request = mapForShop(tool.kind === "area" ? tool.input : { address, city }, location);
      if (validateNames(names) || (request.shopName && (request.center || request.address))) {
        db.prepare("INSERT OR IGNORE INTO b1_run_locations(run,version) VALUES(?,?)").run(run.id, location.version);
      }
      return { request, origins: tool.kind === "walk" ? origins : undefined };
    },
  );
  if ("places" in query) return investigatePlaceDetails(query.places, signal);
  const base = await investigateMap(query.request, signal);
  return query.origins ? investigateWalks(base, query.origins, query.request.city ?? "", signal) : base;
}

/** 商户可回查完整地图依据。只有实际检索周边才向模型提供搜索范围、地点样本和数量。 */
function mapResult(kind: MapTool["kind"], result: B1MapResult): FieldResult {
  const { notes, route, places, keyword, radiusMeters, ...facts } = result;
  const observedAt = businessTimestamp(result.observedAt);
  const limitations = [...notes];
  // 工具按来源和原始编号引用地点。精确坐标和绘图 ID 留在商户证据里，避免挤掉较远地点。
  let remaining = executionLimits.receiptBytes / 2;
  const sample = [];
  for (const { name, address, category, floor, distanceMeters, references, needsReview } of places) {
    const place = { name, address, category, floor, distanceMeters, references, needsReview };
    remaining -= Buffer.byteLength(JSON.stringify(place)) + 1;
    if (remaining < 0) break;
    sample.push(place);
  }
  const truncated = sample.length < places.length;
  if (truncated) limitations.push("仅列出前 " + sample.length + " 个点位，数量口径见整批计数。");
  const status = result.status === "ready" && truncated ? "partial" : result.status === "needs_input" ? "unavailable" : result.status;
  const label = status === "unavailable" ? (result.status === "needs_input" ? "待补充位置" : "暂不可用")
    : kind === "locate" ? "已定位，尚未检索周边" : status === "partial" ? "仅获部分资料"
    : result.counts?.unique === 0 ? "本次未匹配" : "已核查";
  const search = kind === "area" ? { keyword: keyword || undefined, radiusMeters } : undefined;
  const summary = [result.label];
  if (search) {
    if (keyword) summary.push(keyword);
    summary.push(radiusMeters + " 米");
  }
  summary.push(label);
  if (result.counts) summary.push(result.counts.unique + " 个点位");
  if (result.source) summary.push(result.source);
  const coverage = { source: result.source, observedAt };
  return {
    status, truncated, summary: summary.join(" · "),
    coverage: search ? {
      ...coverage, totalPlaces: result.counts?.unique ?? null, returnedPlaces: result.counts ? sample.length : null,
    } : coverage,
    evidence: mapEvidenceForHistory(result),
    data: { ...facts, observedAt, ...search, places: search && result.counts ? sample : undefined, route: route && {
      origin: route.origin, destination: route.destination, source: route.source,
      distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds,
    } },
    limitations,
  };
}

/** 在执行和写入前重新核对当前尝试和文件授权。仅本店可调查周边，跨店不开放现场工具。 */
export async function runField(
  run: Run, tool: FieldTool, signal: AbortSignal, token: string, file?: ReturnType<typeof readOriginal>,
): Promise<FieldResult> {
  signal.throwIfAborted();
  /** 以持久化凭证和本轮范围为准，不接受换轮、失租或已撤回的文件。 */
  function check(db: DatabaseSync): void {
    const current = authorizedRun(db, token);
    if (current.id !== run.id || current.attempt !== run.attempt || isGroupScope(current.scope)) {
      throw new ShopError(403, "本轮不允许使用现场资料。");
    }
    if (tool.kind === "reviews") {
      if (!file || file.item.id !== tool.input.id) throw new ShopError(403, "请使用本轮授权的文件版本。");
      readFileMeta(db, current, file.item.id);
    }
  }
  withShopDb(check);
  const input = contextSchema.parse(JSON.parse(run.input));
  if (tool.kind !== "reviews") {
    const receipt = await investigate(token, tool, input, signal);
    signal.throwIfAborted();
    withShopDb(check);
    return mapResult(tool.kind, receipt);
  }
  if (!file) throw new ShopError(404, "缺少现场资料。");
  const source = { ...file, check };
  const shopName = input.evidenceScope === "store" ? requireOwnedShop(run.owner, run.scope).merchant.name : null;
  return reviewSamples(source, run.scope, run.session, shopName, tool.input, signal);
}
