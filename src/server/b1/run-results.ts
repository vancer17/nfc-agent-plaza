/** B1 工具回执的业务存档。读取、计算与引用分开记账，浏览器只展示来源信息和已经核算的短摘要。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ChatSource, FieldEvidence } from "@/domain/b1/chat";
import { businessTimestamp } from "@/domain/b1/evidence";
import { ShopError } from "@/server/shops/http";
import { bindContextFile, digest, publish, readSource, type Run } from "./chat-store";
import { datasetResultSchema } from "./dataset-schema";
import { datasetRef, fileRef, readFileMeta, type FileRef, type Material } from "./run-materials";

/** 缓存与归档共用口径版本。新版按指标保留缺口、已知小计和可比变化，旧查询不得复用。 */
export const analysisRevision = 4;
/** 模型只能引用本轮实读文件、确认送达的图片或有效计算结果。 */
export const citeSchema = z.strictObject({
  ids: z.array(z.uuid()).min(1).describe("支撑本次回答的 resultId、已读取正文或随附图片的文件版本 id，支持分批追加。"),
});

/** 报告补件的依据来自固定配方，只有旧版式还依赖原来的自动引用记录。 */
type ArchivedSource = "recipe" | "legacy";

/** 校验回执与本轮文件和页签的绑定。缓存中的数据不能延长原件授权。 */
function verifyFile(db: DatabaseSync, run: Run, ref: FileRef, archived?: ArchivedSource): void {
  if (archived && !db.prepare(`SELECT 1 FROM b1_workspace_turn_refs t
    WHERE t.sessionId=? AND t.turnId=? AND t.item=? AND (?=0 OR EXISTS(
      SELECT 1 FROM b1_run_citations c WHERE c.run=? AND c.source=t.item))`)
    .get(run.session, run.turn_id, ref.fileId, Number(archived === "legacy"), run.id)) {
    throw new ShopError(403, "缺少原轮次的资料依据。");
  }
  // 临时页签在运行结束时释放。补件只使用已登记的原始回执，并复核实读记录和不可变文件版本。
  if (ref.datasetId && !archived) {
    const current = datasetRef(db, run, ref.datasetId);
    if (current.fileId !== ref.fileId || current.sheet !== ref.sheet || current.version !== ref.version) {
      throw new ShopError(403, "工作表已失效。");
    }
  } else if (readFileMeta(db, run, ref.fileId).version !== ref.version) throw new ShopError(403, "资料版本已失效。");
}

const receipt = z.object({
  resultId: z.uuid().optional(), status: datasetResultSchema.shape.status,
  sourceRefs: z.array(z.union([fileRef, z.object({ snapshot: z.string() }), z.object({ supplement: z.uuid() }), z.object({ evidenceId: z.uuid() })])),
});
/** 复查先前执行回执的真实来源，禁止根据展示标题或正文链接推断引用。 */
export function checkReceipt(
  db: DatabaseSync, run: Run, value: string, archived?: ArchivedSource,
): { resultId?: string; status: string; ids: string[] } {
  const refs = receipt.parse(JSON.parse(value));
  const ids = [];
  for (const ref of refs.sourceRefs) {
    if ("supplement" in ref && (ref.supplement !== run.turn_id)) {
      throw new ShopError(403, "该填报不属于本轮。");
    }
    if ("fileId" in ref) {
      verifyFile(db, run, ref, archived);
      ids.push(ref.fileId);
    }
  }
  return { resultId: refs.resultId, status: refs.status, ids };
}

/** 在工具事务内复核整批依据，任一越权即回滚。回执仅统计含原件的去重确认量和本次新增量。 */
export function citeSources(db: DatabaseSync, run: Run, ids: readonly string[]): string {
  const confirmed = new Set<string>();
  const invalid = new ShopError(403, "只能引用本轮已经读取的资料或可用的计算结果。");
  const result = db.prepare("SELECT operation,receipt FROM b1_run_results WHERE run=? AND id=?");
  const read = db.prepare("SELECT 1 FROM b1_workspace_turn_refs WHERE sessionId=? AND turnId=? AND item=?");
  for (const id of new Set(ids)) {
    const row = result.get(run.id, id);
    if (row) {
      if (row.operation === "public_search") throw new ShopError(422, "检索清单仅供查找来源，请引用本轮已读取网页的 resultId。");
      const checked = checkReceipt(db, run, String(row.receipt));
      if (checked.resultId !== id || checked.status === "unavailable") throw invalid;
      for (const file of checked.ids) confirmed.add(file);
    } else {
      if (!read.get(run.session, run.turn_id, id)) throw invalid;
      readFileMeta(db, run, id);
    }
    confirmed.add(id);
  }
  const insert = db.prepare("INSERT OR IGNORE INTO b1_run_citations(run,source) VALUES(?,?)");
  let added = 0;
  for (const id of confirmed) {
    const source = readSource(db, run, id);
    if (!source) throw invalid;
    if (insert.run(run.id, id).changes) {
      added++;
      publish(db, run, { type: "source", source: { ...source, stage: "cited" } });
    }
  }
  return JSON.stringify({ confirmed: confirmed.size, added });
}

/** 将目录查询转换为有限的模型回执，逐项复核实际可见版本，排除预览链接和内部来源。 */
export function searchResult(db: DatabaseSync, run: Run, ids: readonly string[], query: string): string {
  const sourceRefs = [], items = [];
  const titleMatch = db.prepare("SELECT 1 WHERE instr(lower(?),lower(?))>0");
  for (const id of ids.slice(0, 10)) {
    const { title, version, kind, mime, size } = readFileMeta(db, run, id);
    // 笔记也可按正文或语义命中。标题不足以解释命中时，检索本身已透露与内容有关的信息。
    const fromContent = kind === "note" && !titleMatch.get(title, query);
    bindContextFile(db, run, id, version, fromContent ? "content" : "catalog");
    sourceRefs.push({ fileId: id, version });
    items.push({ id, title, version, kind, mime, size });
    const prior = readSource(db, run, id);
    if (prior && prior.stage !== "provided") continue;
    publish(db, run, { type: "source", source: prior?.imageStatus ? { ...prior, stage: "searched" } : {
      id, fileId: id, version, fileName: title, name: "经营资料", stage: "searched", summary: "已在资料目录中找到，尚未读取原件。",
    } });
  }
  const truncated = ids.length > items.length;
  return JSON.stringify({
    status: !items.length ? "unavailable" : truncated ? "partial" : "ready", data: { items },
    summary: "检索到 " + items.length + " 份资料。", coverage: { returned: items.length }, sourceRefs,
    limitations: truncated ? ["仅显示前 10 份资料，请按关键词缩小范围。"] : [], truncated,
  });
}

/** 原子提交页签、读取事实、结果、现场证据与可见摘要。原文片段和文件目录只在运行期间暂存。 */
export function saveResult(
  db: DatabaseSync, run: Run, operation: string, name: string, parameters: object,
  material: Material & Pick<ChatSource, "publicLinks">, evidence?: FieldEvidence,
): string {
  const { result, files, sheets } = material;
  const { summary, limitations, truncated, details } = result;
  const [file] = files;
  const persistent = operation !== "file";
  const resultId = persistent ? randomUUID() : undefined;
  const read = !sheets && result.status !== "unavailable";
  let fileName: string | undefined;
  for (const ref of files) {
    verifyFile(db, run, ref);
    const item = readFileMeta(db, run, ref.fileId);
    // 即使未达到“可引用正文”的标准，页签名、行数及解析缺口也取自原件。
    bindContextFile(db, run, item.id, item.version, "content");
    fileName = item.title;
    if (read) db.prepare("INSERT OR IGNORE INTO b1_workspace_turn_refs(sessionId,turnId,item) VALUES(?,?,?)")
      .run(run.session, run.turn_id, item.id);
    const previous = readSource(db, run, item.id);
    if (persistent && (previous?.stage === "read" || previous?.stage === "cited")) continue;
    publish(db, run, { type: "source", source: {
      id: item.id, fileId: item.id, version: item.version, fileName: item.title, name: "经营资料",
      stage: read ? "read" : "searched", summary: persistent && read ? "已核对原件，计算结果见本轮分析过程。" : summary,
      limitations: persistent ? previous?.limitations : limitations, truncated: persistent ? previous?.truncated : truncated,
    } });
  }
  for (const page of sheets ?? []) {
    if (page.datasetId) db.prepare("INSERT INTO b1_run_datasets(id,run,file_id,version,sheet) VALUES(?,?,?,?,?)")
      .run(page.datasetId, run.id, file.fileId, file.version, page.sheet);
  }
  const sourceRefs = files.length || !persistent ? files : evidence || material.publicLinks ? [{ evidenceId: resultId }] :
    [{ snapshot: digest(run.id + "-" + run.attempt), asOf: businessTimestamp(run.as_of) }];
  const text = JSON.stringify({ ...result, sourceRefs, resultId });
  if (resultId) {
    // 商业地点的评分、人均与营业时间只允许当轮查阅。持久化结果与历史共用同一份受限投影。
    // 网页和检索清单仅作核实线索，业务存档保留访问日期和来源，不把外部正文写入报表。
    const archived = material.publicLinks
      ? JSON.stringify({ ...result, data: { links: material.publicLinks }, sourceRefs, resultId })
      : evidence?.kind === "map" && evidence.details
      ? JSON.stringify({ ...result, data: { ...result.data, details: evidence.details }, sourceRefs, resultId }) : text;
    db.prepare("INSERT INTO b1_run_results(id,run,operation,revision,parameters,receipt) VALUES(?,?,?,?,?,?)")
      .run(resultId, run.id, operation, analysisRevision, JSON.stringify(parameters), archived);
    // 评价的筛选与翻页各自有结果编号，整份评价集只发布一个可回查入口。
    const shared = evidence?.kind === "reviews" && db.prepare(`SELECT 1 FROM b1_run_evidence
      WHERE run=? AND json_extract(payload,'$.kind')='reviews' AND json_extract(payload,'$.datasetId')=?`)
      .get(run.id, evidence.datasetId);
    if (evidence && !shared) {
      db.prepare("INSERT INTO b1_run_evidence(run,id,payload) VALUES(?,?,?)").run(run.id, resultId, JSON.stringify(evidence));
      publish(db, run, { type: "evidence", text: summary, evidence });
    }
    publish(db, run, { type: "source", source: {
      id: resultId, resultId, name, summary: summary.slice(0, 300), publicLinks: material.publicLinks,
      stage: result.status === "unavailable" || operation === "public_search" ? "searched" : "read",
      fileId: file?.fileId, version: file?.version, sheet: file?.sheet, fileName, metric: result.metric, details, limitations, truncated,
    } });
  }
  return text;
}
