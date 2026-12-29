/** B1 经营报告登记与恢复。只消费同轮不可变结果，异步生成不持有写锁，发布前再次核对权限与依据。 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { reportDownloads, type ChatReport } from "@/domain/b1/chat";
import { workspaceFileLimit, workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { exchange, readRun, writeChat, type Run } from "./chat-store";
import { currentScope, isGroupScope } from "./group-scope";
import { generateReport, reportLayout, reportSchema, type ReportInput, type ReportLayout, type ReportSource } from "./report-generate";
import { checkReceipt } from "./run-results";
import { authorizedRun } from "./run-snapshot";
import { insertWorkspaceItem, workspaceBytesIn, workspaceSchema } from "./workspace-store";

/** 本店的一份报告，查阅及补件始终绑定会话和原始业务轮次。 */
interface Address { owner: string; shop: string; sessionId: string; turnId: string }
/** 仅对已登记的两类原件开放读取。PDF 与 Word 都从同一份 HTML 离线导出。 */
type Format = "html" | "xlsx";
const recipeSchema = reportSchema.extend({ layout: z.literal([2, reportLayout]).optional() });

/** 配方版式独立于同名报告的版本号。未登记版式的原件按首版修复，不将版式作为工具参数。 */
function readRecipe(raw: string): { input: ReportInput; layout: ReportLayout } {
  const { layout = 1, ...input } = recipeSchema.parse(JSON.parse(raw));
  return { input, layout };
}

const registration = z.object({
  recipe: z.string().transform(readRecipe), version: z.int().positive(), summary: z.string(), html_id: z.uuid(), html_digest: z.string(),
  workbook_id: z.uuid().nullable(), workbook_digest: z.string().nullable(),
});
/** 取自业务登记表的不可变生成配方与原件身份，未请求明细与明细待恢复分别表示。 */
type Registration = z.infer<typeof registration>;

/** 内容一致才能恢复原件，禁止用同名新报告覆盖早期下载。 */
function checksum(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 逐节复核同轮回执和原件版本。补件的结果清单取自原配方，旧版还需核验当时随报告写入的自动引用。 */
function sources(db: DatabaseSync, run: Run, input: ReportInput, layout?: ReportLayout): ReportSource[] {
  if (isGroupScope(run.scope)) throw new ShopError(403, "经营报告仅适用于本店会话。");
  const archived = layout === undefined ? undefined : layout === 1 || layout === 2 ? "legacy" : "recipe";
  let remaining = workspaceFileLimit;
  const records = [];
  const lookup = db.prepare(`SELECT operation,parameters,receipt FROM b1_run_results r WHERE id=? AND run=?
    AND (?=0 OR EXISTS(SELECT 1 FROM b1_run_citations c WHERE c.run=r.run AND c.source=r.id))`);
  for (const { resultId } of input.sections) {
    const row = lookup.get(resultId, run.id, Number(archived === "legacy"));
    if (!row) throw new ShopError(403, "请只选用本轮已经核实的结果。");
    const receipt = String(row.receipt), parameters = String(row.parameters);
    remaining -= Buffer.byteLength(receipt) + Buffer.byteLength(parameters);
    if (remaining < 0) throw new ShopError(413, "所选结果的原始数据过大，请按范围汇总后再生成报告。");
    const checked = checkReceipt(db, run, receipt, archived);
    if (checked.resultId !== resultId || checked.status === "unavailable") throw new ShopError(422, "缺少可核实的经营数据。");
    records.push({ id: resultId, operation: String(row.operation), parameters, receipt });
  }
  return records;
}

/** 按原始登记查询，缺失文件不能导致配方遗失或自动选择别的版本。 */
function registered(db: DatabaseSync, runId: string): Registration | null {
  const row = db.prepare(`SELECT recipe,version,summary,html_id,html_digest,workbook_id,workbook_digest
    FROM b1_run_reports WHERE run=?`).get(runId);
  return row ? registration.parse(row) : null;
}

/** 提供给商户的可交付格式来自实际原件。列表仅查询长度，不在历史页加载每份文件内容。 */
export function projectReport(db: DatabaseSync, runId: string): ChatReport | null {
  const record = registered(db, runId);
  if (!record) return null;
  const { title } = record.recipe.input;
  const available = db.prepare(`SELECT 1 FROM b1_workspace_items i JOIN b1_workspace_blobs b ON b.digest=i.digest
    JOIN b1_runs r ON r.owner=i.owner AND r.scope=i.shop AND r.session=i.sessionId AND r.turn_id=i.turnId
    WHERE r.id=? AND i.id=? AND i.digest=? AND i.version=? AND i.kind='result' AND length(b.bytes)=i.size`);
  const html = Boolean(available.get(runId, record.html_id, record.html_digest, record.version));
  const excel = Boolean(record.workbook_id && available.get(runId, record.workbook_id, record.workbook_digest, record.version));
  const missing: Format[] = [];
  if (!html) missing.push("html");
  if (record.workbook_id && !excel) missing.push("xlsx");
  return { title, fileName: title + (!html && excel ? ".xlsx" : ".html"), artifactId: record.html_id, version: record.version,
    html, excel, summary: record.summary, missing: missing.length ? missing : undefined };
}

/** 报告内容只写入原会话。经营者可分别保存主报告和工作簿，不通过产物间接授权原始附件。 */
function storeFile(db: DatabaseSync, run: Run, input: ReportInput, version: number, format: Format, id: string, bytes: Buffer): void {
  insertWorkspaceItem(db, run.owner, run.scope, {
    id, origin: "b1-report/" + run.turn_id + "/" + format, title: input.title + "." + format, bytes,
    sessionId: run.session, turnId: run.turn_id, version, kind: "result", scope: "session",
    mime: format === "html" ? "text/html" : workspaceMimes[".xlsx"],
  });
}

/** 从实际业务登记刷新当前轮次的可见报告，保存成功后才允许发布终态。 */
function updateTurn(db: DatabaseSync, run: Run): ChatReport {
  const report = projectReport(db, run.id);
  if (!report) throw new ShopError(410, "本轮报告登记已失效。");
  const visible = exchange(run);
  visible.report = report;
  visible.turnId = run.turn_id;
  run.visible = JSON.stringify(visible);
  db.prepare("UPDATE b1_runs SET visible=? WHERE id=?").run(run.visible, run.id);
  return report;
}

/** 重放只返回经复核的原登记。调用参数和已登记配方不一致时禁止替换本轮报告。 */
export function reportReceipt(db: DatabaseSync, run: Run, input: ReportInput): string {
  const record = registered(db, run.id);
  if (!record || JSON.stringify(record.recipe.input) !== JSON.stringify(input)) {
    throw new ShopError(409, "本轮已有一份主报告，请新开一轮生成其他版本。");
  }
  const sectionCount = sources(db, run, input).length;
  const report = projectReport(db, run.id);
  if (!report) throw new ShopError(409, "本轮报告尚未登记。");
  return JSON.stringify({
    reportId: record.html_id, version: record.version, sectionCount, summary: record.summary,
    preview: report.html, missing: report.missing, downloads: reportDownloads(report).map(
      /** 模型只需知道经营者能在报告卡选择哪些格式。 */
      (download: { name: string }): string => download.name,
    ),
  });
}

/** 离线生成后在工具事务内复核并登记原件、版本及依赖配方。仅显式引用工具可以标注回答依据。 */
export async function prepareReport(
  token: string, input: ReportInput, signal: AbortSignal,
): Promise<(db: DatabaseSync, run: Run) => string> {
  const selected = withShopDb(
    /** 生成前拒绝越权来源、重复版本和跨店请求。 */
    (db: DatabaseSync): ReportSource[] => {
      const run = authorizedRun(db, token);
      if (registered(db, run.id)) throw new ShopError(409, "本轮已生成报告。");
      return sources(db, run, input);
    },
  );
  const output = await generateReport(input, selected, signal);
  const htmlDigest = checksum(output.html), workbookDigest = output.workbook ? checksum(output.workbook) : null;
  /** 同一门店同名报告按提交顺序分配版本，删除会话后保留已共享成果的版本号。 */
  return (db: DatabaseSync, run: Run): string => {
    workspaceSchema(db);
    if (registered(db, run.id)) return reportReceipt(db, run, input);
    const highest = db.prepare(`SELECT MAX(version) n FROM (
      SELECT version FROM b1_workspace_items WHERE owner=? AND shop=? AND origin LIKE 'b1-report/%' AND title IN (?,?)
      UNION ALL SELECT p.version FROM b1_run_reports p JOIN b1_runs r ON r.id=p.run
        WHERE r.owner=? AND r.scope=? AND json_extract(p.recipe,'$.title')=?)`)
      .get(run.owner, run.scope, input.title + ".html", input.title + ".xlsx", run.owner, run.scope, input.title);
    const version = Number(highest?.n ?? 0) + 1, htmlId = randomUUID();
    const workbookId = output.workbook || output.workbookMissing ? randomUUID() : null;
    storeFile(db, run, input, version, "html", htmlId, output.html);
    if (workbookId && output.workbook) storeFile(db, run, input, version, "xlsx", workbookId, output.workbook);
    const recipe = JSON.stringify({ ...input, layout: reportLayout });
    db.prepare(`INSERT INTO b1_run_reports(run,recipe,version,summary,html_id,html_digest,workbook_id,workbook_digest)
      VALUES(?,?,?,?,?,?,?,?)`).run(run.id, recipe, version, output.summary, htmlId, htmlDigest, workbookId, workbookDigest);
    updateTurn(db, run);
    return reportReceipt(db, run, input);
  };
}

/** 查阅与修复共用当前门店权限，禁止仅凭报告编号重新授权。 */
function ownedRun(db: DatabaseSync, address: Address): Run | null {
  const { owner, shop, sessionId, turnId } = address;
  if (isGroupScope(shop) || !currentScope(db, owner, shop)) throw new ShopError(404, "找不到本店报告。");
  const row = db.prepare("SELECT id FROM b1_runs WHERE owner=? AND scope=? AND session=? AND turn_id=?")
    .get(owner, shop, sessionId, turnId);
  return row ? readRun(db, String(row.id)) : null;
}

/** 商户只可请求补齐原报告的缺件，不能传入新参数、替换数据、重新消费工具或恢复已删除的会话。 */
export async function repairReport(address: Address, signal: AbortSignal): Promise<ChatReport> {
  const plan = withShopDb(
    /** 已齐全时幂等返回。缺件时仅在原轮次结束后核对固定回执。 */
    (db: DatabaseSync): { report: ChatReport; recipe: Registration["recipe"]; selected?: ReportSource[] } => {
      workspaceSchema(db);
      const run = ownedRun(db, address);
      const record = run && registered(db, run.id);
      const report = run && projectReport(db, run.id);
      if (!run || !record || !report) throw new ShopError(404, "当前会话没有可恢复的报告。");
      const { recipe } = record;
      if (!report.missing?.length) return { report, recipe };
      if (["accepted", "running", "stopping"].includes(run.status)) throw new ShopError(409, "请在本轮结束后补齐报告。");
      return { report, recipe, selected: sources(db, run, recipe.input, recipe.layout) };
    },
  );
  if (!plan.selected) return plan.report;
  const { input, layout } = plan.recipe;
  const output = await generateReport(input, plan.selected, signal, layout);
  signal.throwIfAborted();
  return writeChat(
    /** 再次检查归属和原始内容。只修复仍然缺失的格式，无法复现原文时保留已有下载。 */
    (db: DatabaseSync): ChatReport => {
      const run = ownedRun(db, address);
      const record = run && registered(db, run.id);
      if (!run || !record || record.html_id !== plan.report.artifactId) throw new ShopError(410, "原报告已失效。");
      sources(db, run, input, layout);
      const missing = projectReport(db, run.id)?.missing ?? [];
      if (missing.includes("html")) {
        if (checksum(output.html) !== record.html_digest) throw new ShopError(409, "无法复现原报告，未覆盖该版本。");
        storeFile(db, run, input, record.version, "html", record.html_id, output.html);
      }
      if (missing.includes("xlsx") && record.workbook_id && output.workbook) {
        const digest = checksum(output.workbook);
        if (record.workbook_digest && digest !== record.workbook_digest) throw new ShopError(409, "无法复现原明细，未覆盖该版本。");
        storeFile(db, run, input, record.version, "xlsx", record.workbook_id, output.workbook);
        db.prepare("UPDATE b1_run_reports SET workbook_digest=? WHERE run=?").run(digest, run.id);
      }
      return updateTurn(db, run);
    },
  );
}

/** 当前业务轮次或已经保存的门店报告。历史明细只接受同轮显式关联的归档版本。 */
interface Delivery {
  report: ChatReport | null;
  html?: string;
  xlsx?: string;
  legacy?: boolean;
  csv?: { id: string; title: string }[];
}

/** 仅服务于仍存在的历史共享报告，最后一份退出后移除。没有明确关系的同名文件不能作为明细。 */
function archivedReport(db: DatabaseSync, address: Address): Delivery {
  const { owner, shop, sessionId, turnId } = address;
  const originals = db.prepare(`SELECT i.id,i.title,i.mime,i.version FROM b1_workspace_items i
    JOIN b1_workspace_blobs b ON b.digest=i.digest AND length(b.bytes)=i.size
    WHERE owner=? AND shop=? AND sessionId=? AND turnId=? AND scope='shop' AND kind='result'
      AND sourcePath IS NOT NULL AND mime IN ('text/html',?) ORDER BY mime='text/html' DESC LIMIT 2`)
    .all(owner, shop, sessionId, turnId, workspaceMimes[".xlsx"]);
  const [first, second] = originals;
  if (!first) throw new ShopError(404, "未在门店资料中找到这份报告。");
  if (second?.mime === first.mime) throw new ShopError(409, "本轮保存了多份成果，请在门店资料中按版本打开。");
  const html = first.mime === "text/html" ? String(first.id) : undefined;
  let xlsx = html ? undefined : String(first.id);
  const csv: { id: string; title: string }[] = [];
  if (html) {
    const linked = db.prepare(`SELECT i.id,i.title,i.mime FROM b1_workspace_sources e
      JOIN b1_workspace_items i ON i.id=e.source JOIN b1_workspace_blobs b ON b.digest=i.digest AND length(b.bytes)=i.size
      WHERE e.item=? AND i.owner=? AND i.shop=? AND i.turnId=? AND i.sourcePath IS NOT NULL
        AND ((i.mime=? AND i.kind='result') OR (i.mime='text/csv' AND i.kind='process')) ORDER BY e.rowid`);
    for (const file of linked.iterate(html, owner, shop, turnId, workspaceMimes[".xlsx"])) {
      if (file.mime === "text/csv") csv.push({ id: String(file.id), title: String(file.title) });
      else if (!xlsx) xlsx = String(file.id);
      else throw new ShopError(409, "报告关联了多份工作簿，请在门店资料中按版本打开。");
    }
  }
  return { html, xlsx, csv, legacy: true, report: { title: String(first.title).replace(/\.(html?|xlsx)$/i, ""),
    version: Number(first.version), artifactId: html, html: Boolean(html), excel: Boolean(xlsx || csv.length) } };
}

/** 复查原会话或显式保存到本店的版本。保存一份报告不会延长另一种格式的可见期。 */
function lookup(db: DatabaseSync, address: Address): Delivery {
  const run = ownedRun(db, address);
  if (run) {
    const report = projectReport(db, run.id);
    if (!report) return { report: null };
    const row = registered(db, run.id);
    return { report, html: report.html ? row?.html_id : undefined, xlsx: report.excel ? row?.workbook_id ?? undefined : undefined };
  }
  const { owner, shop, sessionId, turnId } = address;
  const origin = "b1-report/" + turnId + "/";
  const files = db.prepare(`SELECT i.id,i.title,i.version,i.origin FROM b1_workspace_items i
    JOIN b1_workspace_blobs b ON b.digest=i.digest AND length(b.bytes)=i.size
    WHERE owner=? AND shop=? AND sessionId=? AND turnId=? AND scope='shop' AND kind='result' AND origin IN (?,?)`)
    .all(owner, shop, sessionId, turnId, origin + "html", origin + "xlsx");
  if (!files.length) {
    if (db.prepare("SELECT 1 FROM b1_sessions WHERE id=? AND owner=? AND scope=?").get(sessionId, owner, shop)) {
      throw new ShopError(404, "本次会话中找不到该轮报告。");
    }
    return archivedReport(db, address);
  }
  let html, xlsx;
  for (const file of files) {
    if (file.origin === origin + "html") html = String(file.id);
    else xlsx = String(file.id);
  }
  return { html, xlsx, report: { title: String(files[0].title).replace(/\.(html|xlsx)$/, ""),
    artifactId: html, version: Number(files[0].version), html: Boolean(html), excel: Boolean(xlsx) } };
}

/** 下载原件或受限的归档明细，元数据请求不加载正文。 */
interface ReportFile { report: ChatReport | null; legacy?: boolean; body?: Buffer | { path: string; csv: Buffer }[] }

/** 查询与读取使用同一连接，不接受客户端提供的路径。格式转换在连接释放后进行。 */
export function registeredReport(
  owner: string, shop: string, sessionId: string, turnId: string, format: Format | "meta", signal: AbortSignal,
): ReportFile {
  return withShopDb(
    /** 先验证门店、轮次与关联版本，仅下载时加载实际字节。 */
    (db: DatabaseSync): ReportFile => {
      workspaceSchema(db);
      const delivery = lookup(db, { owner, shop, sessionId, turnId });
      const { report, legacy, html, csv } = delivery;
      if (format === "meta") return { report };
      const id = delivery[format];
      const ctx = legacy && html ? { via: html } : { sessionId };
      if (id) return { report, legacy, body: workspaceBytesIn(db, owner, shop, ctx, id) };
      if (format === "xlsx" && csv?.length) {
        const sources = [];
        let remaining = 24 * 1024 * 1024;
        for (const file of csv) {
          signal.throwIfAborted();
          const bytes = workspaceBytesIn(db, owner, shop, ctx, file.id);
          remaining -= bytes.length;
          if (remaining < 0) throw new ShopError(413, "报告明细过大，请在门店资料中下载原件。");
          sources.push({ path: file.title, csv: bytes });
        }
        return { report, legacy, body: sources };
      }
      throw new ShopError(404, "本轮没有可下载的该格式，缺失文件可在原会话补齐。");
    },
  );
}
