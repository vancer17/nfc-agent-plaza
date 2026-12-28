/** B1 现场调查工具。只使用本轮实际授予的来源，模型回执与商户可回查的证据分开返回。 */
import "server-only";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { mapEvidenceForHistory, type B1MapResult, type MapReference } from "@/domain/b1/map-investigation";
import { ShopError } from "@/server/shops/http";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";
import { contextSchema } from "./chat-input";
import type { Run } from "./chat-store";
import { mapForShop, mapProvenance } from "./field-investigation";
import { inspectFieldPhoto } from "./field-photo";
import { isGroupScope } from "./group-scope";
import { mapRequestSchema } from "./map-investigation";
import { investigatePlaceDetails, investigateWalks, type WalkingOrigin } from "./maps/follow-up";
import { reviewSamples, reviewsSchema } from "./reviews";
import type { FieldResult } from "./run-field-store";
import { readFileMeta, type readOriginal } from "./run-materials";
import { authorizedRun } from "./run-snapshot";

export { reviewsSchema };
export type { FieldResult };

/** 地图工具不收坐标和店铺标识，用户位置与正式入口由服务端解析。 */
export const areaSchema = z.strictObject({
  address: mapRequestSchema.shape.address.describe("默认使用已确认的门店位置。另指定终点时照抄经营者提供的地名或本轮地点回执，不能补写门牌。"),
  city: mapRequestSchema.shape.city.describe("仅使用门店资料、经营者原话或本轮地点回执明确给出的城市。"),
  keyword: mapRequestSchema.shape.keyword.describe("调查周边业态或设施时提供搜索词，只查位置或步行路线时省略。"),
  origin: mapRequestSchema.shape.origin.describe("步行到店的起点，照抄经营者原话或本轮地点回执中的名称。"),
  radiusMeters: mapRequestSchema.shape.radiusMeters.describe("搜索半径，单位为米。"),
});
const reference = z.strictObject({ source: z.string().trim().min(1).max(80), id: z.string().trim().min(1).max(160) });
/** 只允许由同轮地图回执提供的供应商及原始编号。 */
export const placeSchema = z.strictObject({ refs: z.array(reference).min(1).max(5) });
/** 起点是经营者原话或真实地点引用，终点默认使用当前门店。 */
export const walkSchema = areaSchema.pick({ address: true, city: true }).extend({
  origins: z.array(z.union([reference, z.strictObject({ name: z.string().trim().min(1).max(200) })])).min(1).max(5),
});
/** 照片只接收已获准的工作区版本号，不允许任意网址或磁盘路径。 */
export const photoSchema = z.strictObject({ id: z.uuid() });

/** 从各自工具的输入契约推导已校验的分派参数。 */
export type FieldTool =
  | { kind: "area"; input: z.infer<typeof areaSchema> }
  | { kind: "place"; input: z.infer<typeof placeSchema> }
  | { kind: "walk"; input: z.infer<typeof walkSchema> }
  | { kind: "photo"; input: z.infer<typeof photoSchema> }
  | { kind: "reviews"; input: z.infer<typeof reviewsSchema> };

/** 当前地图调查仅信任本轮已保存的真实地点，不能从展示文本提取或跨轮借用地点编号。 */
async function investigate(
  run: Run, tool: Extract<FieldTool, {kind: "area" | "place" | "walk"}>, input: z.infer<typeof contextSchema>,
  signal: AbortSignal,
): Promise<B1MapResult> {
  if (input.evidenceScope !== "store") throw new ShopError(403, "仅使用选中资料时无法访问地图。");
  const evidence = withShopDb(
    /** 只读取同轮地点回执，不把旧结论、照片文字或任意附件当成地址授权。 */
    (db: DatabaseSync): B1MapResult[] => {
      const results: B1MapResult[] = [];
      for (const row of db.prepare("SELECT payload FROM b1_run_evidence WHERE run=? AND json_extract(payload,'$.kind')='map'").iterate(run.id)) {
        results.push(JSON.parse(String(row.payload)));
      }
      return results;
    },
  );
  const messages = [input.message, input.original ?? ""];
  for (const reply of input.responses ?? []) messages.push(reply.text);
  const { validateNames, findPlace } = mapProvenance(run.owner, run.scope, input.location ?? null, messages, evidence);
  if (tool.kind === "place") return investigatePlaceDetails(tool.input.refs.map(findPlace), signal);
  const { address, city } = tool.input;
  validateNames([address, city]);
  if (tool.kind === "area") {
    validateNames([tool.input.origin]);
    return mapForShop(tool.input, run.owner, run.scope, input.location, signal);
  }
  const origins = tool.input.origins.map(
    /** 查验所有起点，再发起任何外部定位请求。 */
    (origin: MapReference | { name: string }): WalkingOrigin => {
      if (!("name" in origin)) return findPlace(origin);
      validateNames([origin.name]);
      return origin;
    },
  );
  const base = await mapForShop({ address, city }, run.owner, run.scope, input.location, signal);
  return investigateWalks(base, origins, city ?? "", signal);
}

/** 商户保留完整点位和路线，模型仅取有界样本及整批计数，商业详情不进入历史记录。 */
function mapResult(result: B1MapResult): FieldResult {
  const { notes, route, places, ...facts } = result;
  const limitations = [...notes];
  const sample = places.slice(0, 12);
  if (sample.length < places.length) limitations.push("仅列出前 12 个点位，数量口径见整批计数。");
  const truncated = sample.length < places.length;
  const status = result.status === "ready" && truncated ? "partial" : result.status === "needs_input" ? "unavailable" : result.status;
  const label = status === "ready" ? "已核查" : status === "partial" ? "仅获部分资料"
    : result.status === "needs_input" ? "待补充位置" : "暂不可用";
  return {
    status, truncated,
    coverage: { totalPlaces: result.counts?.unique ?? null, returnedPlaces: sample.length,
      source: result.source, observedAt: result.observedAt },
    evidence: mapEvidenceForHistory(result),
    summary: result.label + " · " + label + (result.source ? " · " + result.source : ""),
    data: { ...facts, places: sample, route: route && {
      origin: route.origin, destination: route.destination, source: route.source,
      distanceMeters: route.distanceMeters, durationSeconds: route.durationSeconds,
    } },
    limitations,
  };
}

/** 在执行和写入前重新核对当前尝试和文件授权。仅附件允许本地读取，跨店不开放现场工具。 */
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
    if (tool.kind === "photo" || tool.kind === "reviews") {
      if (!file || file.item.id !== tool.input.id) throw new ShopError(403, "请使用本轮授权的文件版本。");
      readFileMeta(db, current, file.item.id);
    }
  }
  withShopDb(check);
  const input = contextSchema.parse(JSON.parse(run.input));
  if (tool.kind === "area" || tool.kind === "place" || tool.kind === "walk") {
    const receipt = await investigate(run, tool, input, signal);
    signal.throwIfAborted();
    withShopDb(check);
    return mapResult(receipt);
  }
  if (!file) throw new ShopError(404, "缺少现场资料。");
  const source = { ...file, check };
  const store = input.evidenceScope === "store";
  if (tool.kind === "photo") {
    const evidence = await inspectFieldPhoto(source, run.scope, run.session, store && input.files.includes(file.item.id), signal);
    const { uploadedAt, status, observations, visibleText, limitations } = evidence;
    return { evidence, summary: file.item.title + (status === "analyzed" ? " · 已识别照片" : " · 画面尚未识别"),
      status: status === "unavailable" ? "unavailable" : limitations.length ? "partial" : "ready", truncated: false,
      coverage: { status, observations: observations.length, visibleText: visibleText.length },
      data: { uploadedAt, status, observations, visibleText }, limitations };
  }
  const shopName = store ? requireOwnedShop(run.owner, run.scope).merchant.name : null;
  return reviewSamples(source, run.scope, run.session, shopName, tool.input, signal);
}
