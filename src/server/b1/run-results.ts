/** B1 工具回执的业务存档。读取、计算与引用分开记账，浏览器只展示来源信息和已经核算的短摘要。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ChatSource, FieldEvidence } from "@/domain/b1/chat";
import { businessTimestamp } from "@/domain/b1/evidence";
import { executionLimits } from "@/domain/b1/execution";
import { ShopError } from "@/server/shops/http";
import { digest, exchange, publish, type Run } from "./chat-store";
import { datasetRef, fileRef, readFileMeta, type FileRef, type Material } from "./run-materials";

/** 缓存与归档共用口径版本。新版提供实际填报区间与北京时间，避免命中旧的门店可用性回执。 */
export const analysisRevision = 3;
/** 模型只能引用本轮实读文件、确认送达的图片或有效计算结果。 */
export const citeSchema = z.strictObject({
  ids: z.array(z.uuid()).min(1).max(executionLimits.tools).describe("支撑本次回答的 resultId、已读取正文或随附图片的文件版本 id。"),
});

/** 校验回执与本轮文件和页签的绑定。缓存中的数据不能延长原件授权。 */
function verifyFile(db: DatabaseSync, run: Run, ref: FileRef, archived = false): void {
  if (archived && !db.prepare(`SELECT 1 FROM b1_workspace_turn_refs t JOIN b1_run_citations c ON c.source=t.item
    WHERE t.sessionId=? AND t.turnId=? AND t.item=? AND c.run=?`).get(run.session, run.turn_id, ref.fileId, run.id)) {
    throw new ShopError(403, "缺少原轮次的引用记录。");
  }
  // 临时页签在运行结束时释放。补件只使用已登记的原始回执，并复核已读、引用和不可变文件版本。
  if (ref.datasetId && !archived) {
    const current = datasetRef(db, run, ref.datasetId);
    if (current.fileId !== ref.fileId || current.sheet !== ref.sheet || current.version !== ref.version) {
      throw new ShopError(403, "工作表已失效。");
    }
  } else if (readFileMeta(db, run, ref.fileId).version !== ref.version) throw new ShopError(403, "资料版本已失效。");
}

const receipt = z.object({
  status: z.string(), sourceRefs: z.array(z.union([fileRef, z.object({ snapshot: z.string() }), z.object({ supplement: z.uuid() }), z.object({ evidenceId: z.uuid() })])),
});
/** 复查先前执行回执的真实来源，禁止根据展示标题或正文链接推断引用。 */
export function checkReceipt(db: DatabaseSync, run: Run, value: string, archived = false): { status: string; ids: string[] } {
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
  return { status: refs.status, ids };
}

/** 成批核对引用，任一越权即回滚整个批次。引用计算结果会一并标注其原件版本。 */
export function citeSources(db: DatabaseSync, run: Run, ids: readonly string[]): string {
  const confirmed = new Set<string>();
  const invalid = new ShopError(403, "只能引用本轮已经读取的资料或可用的计算结果。");
  for (const id of ids) {
    const row = db.prepare("SELECT receipt FROM b1_run_results WHERE run=? AND id=?").get(run.id, id);
    if (row) {
      const checked = checkReceipt(db, run, String(row.receipt));
      if (checked.status === "unavailable") throw invalid;
      for (const file of checked.ids) confirmed.add(file);
    } else {
      if (!db.prepare("SELECT 1 FROM b1_workspace_turn_refs WHERE sessionId=? AND turnId=? AND item=?")
        .get(run.session, run.turn_id, id)) throw invalid;
      readFileMeta(db, run, id);
    }
    confirmed.add(id);
  }
  const sources = exchange(run).sources ?? [];
  for (const id of confirmed) {
    const source = sources.find(
      /** 已验证真实来源，展示层仅复用对应的原始文字。 */
      (item: ChatSource): boolean => item.id === id,
    );
    if (!source) throw invalid;
    if (db.prepare("INSERT OR IGNORE INTO b1_run_citations(run,source) VALUES(?,?)").run(run.id, id).changes) {
      publish(db, run, { type: "source", source: { ...source, stage: "cited" } });
    }
  }
  return JSON.stringify({ cited: [...confirmed] });
}

/** 将目录查询转换为有限的模型回执，逐项复核实际可见版本，排除预览链接和内部来源。 */
export function searchResult(db: DatabaseSync, run: Run, ids: readonly string[]): string {
  const sourceRefs = [], items = [];
  const known = new Map<string, ChatSource>();
  for (const source of exchange(run).sources ?? []) known.set(source.id, source);
  for (const id of ids.slice(0, 10)) {
    const { title, version, kind, mime, size } = readFileMeta(db, run, id);
    sourceRefs.push({ fileId: id, version });
    items.push({ id, title, version, kind, mime, size });
    const prior = known.get(id);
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
  db: DatabaseSync, run: Run, operation: string, name: string, parameters: object, material: Material, evidence?: FieldEvidence,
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
    fileName = item.title;
    if (read) db.prepare("INSERT OR IGNORE INTO b1_workspace_turn_refs(sessionId,turnId,item) VALUES(?,?,?)")
      .run(run.session, run.turn_id, item.id);
    const previous = exchange(run).sources?.find(
      /** 页签级的成功不会抹去同一原件中其他页的解析缺口。 */
      (source: ChatSource): boolean => source.id === item.id,
    );
    if (persistent && (previous?.stage === "read" || previous?.stage === "cited")) continue;
    publish(db, run, { type: "source", source: {
      id: item.id, fileId: item.id, version: item.version, fileName: item.title, name: "经营资料",
      stage: read ? "read" : "searched", summary: persistent && read ? "已核对原件，详见本轮分析依据。" : summary,
      limitations: persistent ? previous?.limitations : limitations, truncated: persistent ? previous?.truncated : truncated,
    } });
  }
  for (const page of sheets ?? []) {
    if (page.datasetId) db.prepare("INSERT INTO b1_run_datasets(id,run,file_id,version,sheet) VALUES(?,?,?,?,?)")
      .run(page.datasetId, run.id, file.fileId, file.version, page.sheet);
  }
  const sourceRefs = files.length || !persistent ? files : evidence ? [{ evidenceId: resultId }] :
    operation === "supplement" ? [{ supplement: run.turn_id }] :
      [{ snapshot: digest(run.id + "-" + run.attempt), asOf: businessTimestamp(run.as_of) }];
  const text = JSON.stringify({ ...result, sourceRefs, resultId });
  if (resultId) {
    // 商业地点的评分、人均与营业时间只允许当轮查阅。持久化结果与历史共用同一份受限投影。
    const archived = evidence?.kind === "map" && evidence.details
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
      id: resultId, resultId, name, summary: summary.slice(0, 300), stage: result.status === "unavailable" ? "searched" : "read",
      fileId: file?.fileId, version: file?.version, sheet: file?.sheet, fileName, metric: result.metric, details, limitations, truncated,
    } });
  }
  return text;
}
