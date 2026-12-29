/** B1 本轮资料读取。业务库决定文件版本和会话范围，模型仅接触目录、有限正文及临时页签编号。 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { executionLimits } from "@/domain/b1/execution";
import { diagnosisWindows } from "@/domain/b1/evidence";
import { workspaceKinds, workspaceMimes, type WorkspaceItem } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { shopDataRoot, withShopDb } from "@/server/shops/store";
import { contextSchema, type PreviousContext } from "./chat-input";
import { bindContextFile, finish, type Run } from "./chat-store";
import { parseDatasets, queryDataset, type DatasetKind, type DatasetResult } from "./dataset";
import { extractDocument } from "./document-text";
import { currentMapLocation } from "./field-investigation";
import { isGroupScope } from "./group-scope";
import { recallOperatingNoteFiles } from "./notes";
import { authorizedRun } from "./run-snapshot";
import { searchWorkspaceForAgent, workspaceBytesIn, workspaceItemIn } from "./workspace-store";

/** 仅搜索当前可见的版本；指定笔记时才可能使用本店语义索引。 */
export const searchSchema = z.strictObject({
  query: z.string().trim().max(160).describe("文件标题或笔记关键词，空串列出最近的可见资料。"),
  kind: z.enum(workspaceKinds).optional(),
});
/** 同一份文件通过原始版本编号读取，文本偏移不适用于表格和现场资料。 */
export const openSchema = z.strictObject({
  id: z.uuid().describe("选中文件或搜索结果中的版本编号。"),
  offset: z.int().nonnegative().max(500000).optional().describe("仅用于续读文本，填上一次返回的 nextOffset。"),
});
/** 一次查询使用的文件版本和可选页签。回执及缓存命中必须逐个复核这些标识。 */
export const fileRef = z.object({
  fileId: z.uuid(), version: z.int().positive(), datasetId: z.uuid().optional(), sheet: z.string().optional(),
});
/** 回执中可沿原始版本核实的资料来源。 */
export type FileRef = z.infer<typeof fileRef>;
/** 仅限本轮的目录项，不保存原始单元格。 */
interface SheetEntry { sheet: string; rows: number; columns: number; issue?: string; datasetId?: string }
/** 文件结果与统计结果分离，目录查询不能作为已读事实。 */
export interface Material {
  result: Omit<DatasetResult, "data" | "coverage"> & { data: object; coverage: object };
  files: FileRef[];
  sheets?: SheetEntry[];
}

/** 核实单店可见性及精确版本。指定文件必须仍绑定到本轮，未指定笔记只允许使用最新可见版。 */
export function readFileMeta(db: DatabaseSync, run: Run, id: string): WorkspaceItem {
  const input = contextSchema.parse(JSON.parse(run.input));
  const selected = input.files.includes(id);
  const denied = new ShopError(403, "请选择本轮授权的资料。");
  if (isGroupScope(run.scope) || (!selected && input.evidenceScope === "selectedFiles")) throw denied;
  if (selected && !db.prepare("SELECT 1 FROM b1_workspace_inputs WHERE sessionId=? AND turnId=? AND item=?")
    .get(run.session, run.turn_id, id)) throw denied;
  let item: WorkspaceItem;
  try { item = workspaceItemIn(db, run.owner, run.scope, { sessionId: run.session }, id); }
  catch (error) { if (error instanceof ShopError) throw denied; throw error; }
  if (!selected && item.sourceNoteId && db.prepare(`SELECT 1 FROM b1_workspace_items WHERE owner=? AND shop=?
    AND sourceNoteId=? AND version>? AND (scope='shop' OR sessionId=?)`)
    .get(run.owner, run.scope, item.sourceNoteId, item.version, run.session)) throw denied;
  return item;
}

/** 以一份工具回执的预算保留完整段落。超长单段不截断，避免丢失限定条件。 */
function answerContext(answer: string): Pick<PreviousContext, "上次回答" | "上次回答有省略"> {
  let size = 0, end = 0;
  for (const paragraph of answer.split(/(?<=\n)/)) {
    size += Buffer.byteLength(paragraph);
    if (size > executionLimits.receiptBytes) break;
    end += paragraph.length;
  }
  return { 上次回答: answer.slice(0, end).trim() || undefined, 上次回答有省略: end < answer.length || undefined };
}

/** 只在当前领取事务复用紧邻的可见问答。整轮来源复核通过后才绑定到新轮，供后续外发及下次续聊递归核验。 */
export function previousContext(db: DatabaseSync, run: Run): PreviousContext {
  const input = contextSchema.parse(JSON.parse(run.input));
  if (input.replyTo) return {};
  // 派发前失租重领时，丢弃上次领取引入的依赖，保留本次明确选择的原件。
  if (run.attempt) db.prepare(`DELETE FROM b1_run_context_files WHERE run=? AND file NOT IN
    (SELECT value FROM json_each(?,'$.files'))`).run(run.id, run.input);
  const last = db.prepare(`SELECT r.id,r.input,json_extract(r.visible,'$.answer') answer,c.files
    FROM b1_runs r JOIN b1_session_context c ON c.session=r.session AND c.run=r.id
    WHERE r.owner=? AND r.scope=? AND r.session=? AND r.status='done'
      AND r.seq=(SELECT max(seq) FROM b1_runs WHERE session=? AND id<>?)`)
    .get(run.owner, run.scope, run.session, run.session, run.id);
  if (!last || typeof last.answer !== "string") return {};
  const prior = contextSchema.parse(JSON.parse(String(last.input)));
  if (prior.processorId !== input.processorId || prior.evidenceScope !== input.evidenceScope ||
      (input.evidenceScope === "selectedFiles" && JSON.stringify(prior.files) !== JSON.stringify(input.files))) return {};

  const versions = new Map<string, WorkspaceItem>();
  try {
    for (const row of db.prepare(`SELECT json_extract(value,'$.id') file,json_extract(value,'$.version') version
      FROM json_each(?)`).iterate(last.files)) {
      const item = readFileMeta(db, run, String(row.file));
      if (item.version !== row.version) return {};
      versions.set(item.id, item);
    }
  } catch (error) {
    if (error instanceof ShopError) return {};
    throw error;
  }
  for (const file of versions.values()) bindContextFile(db, run, file.id, file.version);
  const sheets = [];
  if (versions.size) {
    const rows = db.prepare(`SELECT DISTINCT json_extract(receipt,'$.sourceRefs[0].fileId') file,
      json_extract(receipt,'$.sourceRefs[0].sheet') sheet FROM b1_run_results WHERE run=?
      AND operation IN ('describe_dataset','aggregate_dataset','compare_periods')
      AND json_extract(receipt,'$.status')!='unavailable' ORDER BY rowid DESC LIMIT 3`).all(last.id);
    for (const row of rows) {
      const item = versions.get(String(row.file));
      if (item?.kind === "upload") sheets.push({ id: item.id, title: item.title, version: item.version, sheet: String(row.sheet) });
    }
  }
  return { 上次提问: prior.message, ...answerContext(last.answer), 上次核对的工作表: sheets.length ? sheets : undefined };
}

/** 续包包含之前的工具回执。复核所有选入、检索或实读的版本，失效后在同一事务内撤权并终止。 */
export function checkContextFiles(db: DatabaseSync, run: Run): boolean {
  if (!currentMapLocation(db, run)) {
    finish(db, run, { status: "failed", code: "source_unavailable", text: "门店位置已变更或撤回，已停止本轮分析。" });
    return false;
  }
  const files = db.prepare("SELECT file,version FROM b1_run_context_files WHERE run=?");
  try {
    for (const row of files.iterate(run.id)) {
      const current = readFileMeta(db, run, String(row.file));
      if (current.version !== row.version) throw new ShopError(410, "本轮资料版本已变更。");
    }
    return true;
  } catch (error) {
    if (!(error instanceof ShopError)) throw error;
    finish(db, run, { status: "failed", code: "source_unavailable", text: "本轮资料的版本或访问范围已变化，请核对后重新提问。" });
    return false;
  }
}

/** 仅在实际打开或处理指定文件时读取原件，查询页签不再传输整本工作簿。 */
export function readOriginal(token: string, id: string): { item: WorkspaceItem; bytes: () => Buffer } {
  const item = withShopDb(
    /** 缓存命中只需核对元数据。 */
    (db: DatabaseSync): WorkspaceItem => readFileMeta(db, authorizedRun(db, token), id),
  );
  /** 现场资料可能已等待媒体处理槽，取原件时需要重新确认租约和资料版本。 */
  function bytes(): Buffer {
    return withShopDb(
      /** 只在实际读取的连接内查询原件。 */
      (db: DatabaseSync): Buffer => {
        const run = authorizedRun(db, token);
        readFileMeta(db, run, id);
        return workspaceBytesIn(db, run.owner, run.scope, { sessionId: run.session }, id);
      },
    );
  }
  return { item, bytes };
}

/** 按本轮真实登记的映射选择工作表，禁止用其他会话或其他尝试的编号读取本地缓存。 */
export function datasetRef(db: DatabaseSync, run: Run, datasetId: string): FileRef {
  const row = db.prepare("SELECT file_id,version,sheet FROM b1_run_datasets WHERE run=? AND id=?").get(run.id, datasetId);
  if (!row) throw new ShopError(403, "请使用本轮已打开的工作表编号。");
  const item = readFileMeta(db, run, String(row.file_id));
  if (item.version !== row.version) throw new ShopError(403, "请重新打开当前资料。");
  return { fileId: item.id, version: item.version, sheet: String(row.sheet), datasetId };
}

/** 仅返回可以核对的编号，不直接转发索引摘录、旧结论或磁盘路径。 */
export async function searchMaterials(run: Run, args: z.infer<typeof searchSchema>, signal: AbortSignal): Promise<string[]> {
  if (isGroupScope(run.scope)) throw new ShopError(403, "跨店查询不开放资料空间。");
  const input = contextSchema.parse(JSON.parse(run.input));
  const allowed = input.evidenceScope === "selectedFiles" ? input.files : undefined;
  const ids = new Set<string>();
  for (const row of searchWorkspaceForAgent(run.owner, run.scope, run.session, args.query, args.kind, allowed, 11)) {
    ids.add(row.id);
  }
  if (!allowed && args.kind === "note" && args.query && ids.size <= 10) {
    const notes = await recallOperatingNoteFiles(run.owner, run.scope, args.query, signal);
    for (const id of notes) ids.add(id);
  }
  return [...ids].slice(0, 11);
}

/** 工作表缓存只使用服务端分配的编号，按运行和租约尝试隔离。 */
function directory(run: Run): string {
  return join(shopDataRoot(), "b1-runs", run.id + "-" + run.attempt + ".datasets");
}

/** 工作簿只返回目录和受控编号；文档的读取范围、正文缺口和后续偏移均显式标注。 */
export async function openMaterial(
  run: Run, item: WorkspaceItem, bytes: Buffer, offset: number, signal: AbortSignal,
): Promise<Material> {
  const files = [{ fileId: item.id, version: item.version }];
  /** 资料缺口同时返回工具与浏览器；撤权、取消或程序异常不能转成可用内容。 */
  function unavailable(error: unknown, summary: string): Material {
    signal.throwIfAborted();
    if (!(error instanceof ShopError) || ![413, 415, 422, 502, 504].includes(error.status)) throw error;
    return { files, result: { status: "unavailable", summary, data: {}, coverage: {},
      limitations: [error.message], truncated: false } };
  }
  if (item.mime === workspaceMimes[".xlsx"] || item.mime === workspaceMimes[".csv"]) {
    if (offset) throw new ShopError(422, "工作表请按页签编号查询。");
    let pages;
    try { pages = await parseDatasets(item.title, bytes, signal); }
    catch (error) { return unavailable(error, "没有可用的工作表。"); }
    const sheets: SheetEntry[] = [], limitations: string[] = [];
    await mkdir(directory(run), { mode: 0o700, recursive: true });
    for (const { payload, ...page } of pages) {
      if (!payload) {
        limitations.push(page.sheet + " · " + page.issue);
        sheets.push(page);
        continue;
      }
      const datasetId = randomUUID();
      await writeFile(join(directory(run), datasetId), payload, { mode: 0o600, flag: "wx", signal });
      sheets.push({ ...page, datasetId });
    }
    const usable = sheets.length - limitations.length;
    return { files, sheets, result: {
      status: !usable ? "unavailable" : limitations.length ? "partial" : "ready", summary: "已检索页签，有 " + usable + " 张可分析。",
      data: { sheets }, coverage: { sheets: sheets.length, usable }, limitations, truncated: false,
    } };
  }
  let doc;
  try { doc = await extractDocument(item.mime, bytes, signal); }
  catch (error) { return unavailable(error, "未取得可核对的正文。"); }
  if (offset && offset >= doc.text.length) throw new ShopError(422, "请使用上次读取返回的偏移。");
  // 偏移按 JavaScript 字符串计量，避免将补充平面字符拆成两个不完整的代理项。
  let end = Math.min(doc.text.length, offset + 3500);
  if (end < doc.text.length && /[\uD800-\uDBFF]/.test(doc.text[end - 1])) end--;
  const text = doc.text.slice(offset, end);
  const nextOffset = end < doc.text.length ? end : undefined;
  const truncated = doc.truncated || nextOffset !== undefined || offset > 0;
  const limitations = [...doc.limitations];
  if (doc.truncated) limitations.push("超过提取上限，无法覆盖整份原件。");
  if (nextOffset || offset) limitations.push("仅返回指定片段，不代表全文。");
  if (!text.trim()) limitations.push("原件没有可提取的正文。");
  return { files, result: {
    status: !text.trim() ? "unavailable" : truncated || limitations.length ? "partial" : "ready",
    summary: text.trim() ? "已读取第 " + (offset + 1) + " 至 " + end + " 个字符。" : "未取得正文。",
    data: { text, nextOffset }, coverage: { units: doc.units, inspected: doc.inspected, offset, end,
      unit: item.mime === workspaceMimes[".pdf"] ? "页" : item.mime === workspaceMimes[".docx"] ? "段" : "字节" },
    limitations, truncated,
  } };
}

/** 仅将已授权页签的缓存送入统计进程，默认窗口随业务会话固定。 */
export async function analyzeMaterial(
  run: Run, ref: FileRef, kind: DatasetKind, args: object, signal: AbortSignal,
): Promise<Material> {
  if (!ref.datasetId) throw new ShopError(403, "请选择本轮工作表。");
  const payload = await readFile(join(directory(run), ref.datasetId), { signal });
  const result = await queryDataset(kind, args, payload, diagnosisWindows(run.period, new Date(run.as_of)), signal);
  return { files: [ref], result };
}
