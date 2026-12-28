/** B1 经营报告登记与恢复。只消费同轮不可变结果，异步生成不持有写锁，发布前再次核对权限与依据。 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ChatReport } from "@/domain/b1/chat";
import { workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { exchange, readRun, writeChat, type Run } from "./chat-store";
import { currentScope, isGroupScope } from "./group-scope";
import { generateReport, reportSchema, type ReportInput, type ReportSource } from "./report-generate";
import { checkReceipt, citeSources } from "./run-results";
import { authorizedRun } from "./run-snapshot";
import { insertWorkspaceItem, workspaceBytesIn, workspaceSchema } from "./workspace-store";

/** 本店的一份报告，查阅及补件始终绑定会话和原始业务轮次。 */
interface Address { owner: string; shop: string; sessionId: string; turnId: string }
/** 仅对已登记的两类原件开放读取。PDF 与 Word 都从同一份 HTML 离线导出。 */
type Format = "html" | "xlsx";
const registration = z.object({
  recipe: z.string(), version: z.int().positive(), summary: z.string(), html_id: z.uuid(), html_digest: z.string(),
  workbook_id: z.uuid().nullable(), workbook_digest: z.string().nullable(),
});
/** 取自业务登记表的不可变生成配方与原件身份，未请求明细与明细待恢复分别表示。 */
type Registration = z.infer<typeof registration>;

/** 内容一致才能恢复原件，禁止用同名新报告覆盖早期下载。 */
function checksum(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** 只允许通过同轮真实计算回执生成，修复还必须具有原报告发布时的引用事实。 */
function sources(db: DatabaseSync, run: Run, input: ReportInput, archived = false): ReportSource[] {
  if (isGroupScope(run.scope)) throw new ShopError(403, "经营报告仅适用于本店会话。");
  const records = [];
  const lookup = db.prepare(`SELECT operation,parameters,receipt FROM b1_run_results r WHERE id=? AND run=?
    AND (?=0 OR EXISTS(SELECT 1 FROM b1_run_citations c WHERE c.run=r.run AND c.source=r.id))`);
  for (const { resultId } of input.sections) {
    const row = lookup.get(resultId, run.id, Number(archived));
    if (!row) throw new ShopError(403, "请只选用本轮已经核实的结果。");
    const receipt = String(row.receipt);
    if (checkReceipt(db, run, receipt, archived).status === "unavailable") throw new ShopError(422, "缺少可核实的经营数据。");
    records.push({ id: resultId, operation: String(row.operation), parameters: String(row.parameters), receipt });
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
  const { title } = reportSchema.parse(JSON.parse(record.recipe));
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
  if (!record || record.recipe !== JSON.stringify(input)) throw new ShopError(409, "本轮已有一份主报告，请新开一轮生成其他版本。");
  const ids = [];
  for (const source of sources(db, run, input)) ids.push(source.id);
  const report = projectReport(db, run.id);
  return JSON.stringify({ reportId: record.html_id, version: record.version, resultIds: ids,
    summary: record.summary, html: report?.html, excel: report?.excel, missing: report?.missing });
}

/** 在有效工具授权下核验回执，等待离线生成后交给工具事务一次性发布引用、原件、版本与回执。 */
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
    const ids = [];
    for (const source of selected) ids.push(source.id);
    citeSources(db, run, ids);
    const highest = db.prepare(`SELECT MAX(version) n FROM (
      SELECT version FROM b1_workspace_items WHERE owner=? AND shop=? AND origin LIKE 'b1-report/%' AND title IN (?,?)
      UNION ALL SELECT p.version FROM b1_run_reports p JOIN b1_runs r ON r.id=p.run
        WHERE r.owner=? AND r.scope=? AND json_extract(p.recipe,'$.title')=?)`)
      .get(run.owner, run.scope, input.title + ".html", input.title + ".xlsx", run.owner, run.scope, input.title);
    const version = Number(highest?.n ?? 0) + 1, htmlId = randomUUID();
    const workbookId = output.workbook || output.workbookMissing ? randomUUID() : null;
    storeFile(db, run, input, version, "html", htmlId, output.html);
    if (workbookId && output.workbook) storeFile(db, run, input, version, "xlsx", workbookId, output.workbook);
    db.prepare(`INSERT INTO b1_run_reports(run,recipe,version,summary,html_id,html_digest,workbook_id,workbook_digest)
      VALUES(?,?,?,?,?,?,?,?)`).run(run.id, JSON.stringify(input), version, output.summary, htmlId, htmlDigest, workbookId, workbookDigest);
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
    (db: DatabaseSync): { report: ChatReport; input: ReportInput; selected?: ReportSource[] } => {
      workspaceSchema(db);
      const run = ownedRun(db, address);
      const record = run && registered(db, run.id);
      const report = run && projectReport(db, run.id);
      if (!run || !record || !report) throw new ShopError(404, "当前会话没有可恢复的报告。");
      const input = reportSchema.parse(JSON.parse(record.recipe));
      if (!report.missing?.length) return { report, input };
      if (["accepted", "running", "stopping"].includes(run.status)) throw new ShopError(409, "请在本轮结束后补齐报告。");
      return { report, input, selected: sources(db, run, input, true) };
    },
  );
  if (!plan.selected) return plan.report;
  const output = await generateReport(plan.input, plan.selected, signal);
  signal.throwIfAborted();
  return writeChat(
    /** 再次检查归属和原始内容。只修复仍然缺失的格式，无法复现原文时保留已有下载。 */
    (db: DatabaseSync): ChatReport => {
      const run = ownedRun(db, address);
      const record = run && registered(db, run.id);
      if (!run || !record || record.html_id !== plan.report.artifactId) throw new ShopError(410, "原报告已失效。");
      sources(db, run, plan.input, true);
      const missing = projectReport(db, run.id)?.missing ?? [];
      if (missing.includes("html")) {
        if (checksum(output.html) !== record.html_digest) throw new ShopError(409, "无法复现原报告，未覆盖该版本。");
        storeFile(db, run, plan.input, record.version, "html", record.html_id, output.html);
      }
      if (missing.includes("xlsx") && record.workbook_id && output.workbook) {
        const digest = checksum(output.workbook);
        if (record.workbook_digest && digest !== record.workbook_digest) throw new ShopError(409, "无法复现原明细，未覆盖该版本。");
        storeFile(db, run, plan.input, record.version, "xlsx", record.workbook_id, output.workbook);
        db.prepare("UPDATE b1_run_reports SET workbook_digest=? WHERE run=?").run(digest, run.id);
      }
      return updateTurn(db, run);
    },
  );
}

/** 读请求只交付经本店核实的格式。保留旧会话已有的独立读取路径。 */
interface Delivery { report: ChatReport | null; read: (format: Format) => Buffer }

/** 复查原会话或显式保存到本店的版本。保存一份报告不会延长另一种格式的可见期。 */
function lookup(db: DatabaseSync, address: Address): { report: ChatReport | null; html?: string; xlsx?: string } | null {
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
    return null;
  }
  let html, xlsx;
  for (const file of files) {
    if (file.origin === origin + "html") html = String(file.id);
    else xlsx = String(file.id);
  }
  return { html, xlsx, report: { title: String(files[0].title).replace(/\.(html|xlsx)$/, ""),
    artifactId: html, version: Number(files[0].version), html: Boolean(html), excel: Boolean(xlsx) } };
}

/** 返回业务轮次的真实交付清单，下载时重新鉴权，防止在查阅与读取之间撤销权限或删除会话。 */
export function registeredReport(owner: string, shop: string, sessionId: string, turnId: string): Delivery | null {
  const address = { owner, shop, sessionId, turnId };
  return withShopDb(
    /** 只有未命中业务轮次或共享成果时才允许交给已有的历史报告入口。 */
    (db: DatabaseSync): Delivery | null => {
      workspaceSchema(db);
      const initial = lookup(db, address);
      if (!initial) return null;
      /** 每个格式必须对应同一份登记原件。 */
      const read = (format: Format): Buffer => {
        return withShopDb(
          /** 原件不可用时返回缺件提示，不读取同名文件。 */
          (current: DatabaseSync): Buffer => {
            const id = lookup(current, address)?.[format];
            if (!id || id !== initial[format]) throw new ShopError(404, "本轮没有可下载的该格式，缺失文件可在原会话补齐。");
            return workspaceBytesIn(current, owner, shop, { sessionId }, id);
          },
        );
      };
      return { report: initial.report, read };
    },
  );
}
