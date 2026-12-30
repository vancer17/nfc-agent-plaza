/** B1 会话业务工具。凭证绑定单次运行，查询前、异步完成后及缓存命中时复查授权，禁止按问句推断权限。 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { businessTimestamp, diagnosisWindows, type B1Window } from "@/domain/b1/evidence";
import { executionLimits } from "@/domain/b1/execution";
import { isWorkspaceTable } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { calculateMetrics, calculationSchema } from "./calculate-metrics";
import { contextSchema, hasSelectedTable } from "./chat-input";
import { digest, finish, publish, writeChat, type Run } from "./chat-store";
import { aggregateDatasetSchema, comparePeriodsSchema, describeDatasetSchema } from "./dataset";
import { datasetDefaults, datasetResultSchema } from "./dataset-schema";
import { mapTransfer } from "./maps/providers";
import { isGroupScope } from "./group-scope";
import { proposalSchema, proposeNote, refreshProposals } from "./note-proposals";
import type { ReportInput } from "./report-generate";
import { prepareReport, reportReceipt } from "./run-report";
import { imageReceipt } from "./run-images";
import { runField, type FieldTool } from "./run-field";
import {
  analyzeMaterial, checkContextFiles, datasetRef, openMaterial, openSchema, readOriginal, searchMaterials, searchSchema,
} from "./run-materials";
import { analysisRevision, checkReceipt, citeSchema, citeSources, saveResult, searchResult } from "./run-results";
import { finishComputation, reserveComputation, reserveTransfer, settleTransfer } from "./run-resources";
import { authorizedRun, prepareSnapshot } from "./run-snapshot";
import { publicSearchEnabled, runPublicTool, type PublicTool } from "./run-web";
import { runFiles, workspaceSchema } from "./workspace-store";

/** 两份固定方法均为通用知识，不读取经营数据或执行文件中描述的动作。 */
export const methodSchema = z.strictObject({
  method: z.enum([
    /** 渠道、增长与投放评估。 */
    "b1-growth-pulse",
    /** 评价样本、口碑与主题核对。 */
    "b1-review-reputation",
  ]),
});

/** 仅将目录所需能力送至注册层，不向模型交付凭证或任意门店标识。 */
interface ToolScope {
  store: boolean;
  single: boolean;
  tables: boolean;
  proposals: boolean;
}

/** 在派发前允许发现能力，跨店仅有经营数据，附件模式依据真实文件类型收窄。 */
export function toolScope(token: string): ToolScope {
  return withShopDb(
    /** 授权来自业务库中已固定的经营者、范围与版本，文字参数不能扩权。 */
    (db: DatabaseSync): ToolScope => {
      workspaceSchema(db);
      const run = authorizedRun(db, token, true);
      const input = contextSchema.parse(JSON.parse(run.input));
      const store = input.evidenceScope === "store", single = !isGroupScope(run.scope);
      const tables = single && (store || hasSelectedTable(runFiles(db, run.owner, run.scope, run.session, run.turn_id)));
      return { store, single, tables, proposals: store && single && !input.skip && !input.attachmentsOnly };
    },
  );
}

/** 参数均从对应的严格 Schema 推导，调用编号和短期授权由执行服务单独传入。 */
export type RunTool = { name: string } & (
  | { kind: "store"; operation: string; input: object; execute: () => string }
  | { kind: "file"; input: z.infer<typeof openSchema> }
  | { kind: "search"; input: z.infer<typeof searchSchema> }
  | { kind: "describe_dataset"; input: z.infer<typeof describeDatasetSchema> }
  | { kind: "aggregate_dataset"; input: z.infer<typeof aggregateDatasetSchema> }
  | { kind: "compare_periods"; input: z.infer<typeof comparePeriodsSchema> }
  | { kind: "calculate_metrics"; input: z.infer<typeof calculationSchema> }
  | { kind: "method"; input: z.infer<typeof methodSchema> }
  | { kind: "cite"; input: z.infer<typeof citeSchema> }
  | { kind: "proposal"; input: z.infer<typeof proposalSchema> }
  | { kind: "report"; input: ReportInput }
  | FieldTool
  | PublicTool
);

const container = z.union([z.array(z.unknown()), z.record(z.string(), z.unknown())]);
const storeResult = datasetResultSchema.extend({
  data: container, coverage: datasetResultSchema.shape.coverage.optional(), truncated: z.boolean().default(false),
});

/** 固定工具和不可变参数决定同轮复用键。将默认窗口与可省参数显式化，避免重复计算。 */
function parameters(run: Run, tool: RunTool): object {
  if (tool.kind === "file") return { offset: 0, ...tool.input };
  if (tool.kind !== "compare_periods" && tool.kind !== "aggregate_dataset") return tool.input;
  /** 端点按 UTC 归一。实际按北京日粒度裁剪的窗口保存在 coverage。 */
  function window(range: Pick<B1Window, "start" | "end">): Pick<B1Window, "start" | "end"> {
    return { start: new Date(range.start).toISOString(), end: new Date(range.end).toISOString() };
  }
  const defaults = { ...datasetDefaults, timezone: "Asia/Shanghai" };
  if (tool.kind === "aggregate_dataset") {
    const { window: range, ...fields } = tool.input;
    return { ...defaults, ...fields, window: range && window(range) };
  }
  const windows = diagnosisWindows(run.period, new Date(run.as_of));
  const { previous, current, ...fields } = tool.input;
  return { ...defaults, ...fields, previous: window(previous ?? windows.previous), current: window(current ?? windows.current) };
}

/** 单次查询的最终提交动作只在重获授权的数据库事务内运行。 */
type Commit = (db: DatabaseSync, run: Run) => string;

/** 执行耗时处理时不持有数据库写锁。按工具类型读取最少的原件、工作表或经营快照。 */
async function compute(token: string, run: Run, tool: RunTool, signal: AbortSignal): Promise<Commit> {
  const { kind, name } = tool;
  const args = parameters(run, tool);
  if (kind === "public_search" || kind === "public_page") {
    const material = await runPublicTool(run, tool, signal);
    /** 搜索结果仅在同轮可回查，正文不作为门店经营快照。 */
    return (db: DatabaseSync, current: Run): string => saveResult(db, current, kind, name, args, material);
  }
  if (kind === "report") return prepareReport(token, tool.input, signal);
  if (kind === "proposal") {
    /** 草案与可见卡片同事务发布，提交决定始终由商户登录入口处理。 */
    return (db: DatabaseSync, current: Run): string => {
      const proposal = proposeNote(db, current, tool.input);
      publish(db, current, { type: "noteProposal", proposal });
      return JSON.stringify({ proposalId: proposal.id, status: proposal.status });
    };
  }
  if (kind === "cite") {
    /** 引用只记录实际已读来源，不触发读取。 */
    return (db: DatabaseSync, current: Run): string => citeSources(db, current, tool.input.ids);
  }
  if (kind === "calculate_metrics") {
    /** 纯算术使用本轮调用缓存和预算，不建立门店快照或可供报告引用的资料记录。 */
    return (): string => calculateMetrics(tool.input);
  }
  if (kind === "method") {
    const { method } = methodSchema.parse(tool.input);
    const path = join(process.cwd(), "scripts/b1-field-tools/methods", method, "SKILL.md");
    const guide = await readFile(path, { encoding: "utf8", signal });
    /** 方法不冒充真实经营证据。 */
    return (): string => guide;
  }
  if (kind === "search") {
    const ids = await searchMaterials(run, tool.input, signal);
    /** 只发布当前仍能访问的文件。 */
    return (db: DatabaseSync, current: Run): string => searchResult(db, current, ids);
  }
  if (kind === "store") {
    await prepareSnapshot(run, signal);
    signal.throwIfAborted();
    const result = storeResult.parse(JSON.parse(tool.execute()));
    const coverage = { ...result.coverage, 时区: "北京时间", asOf: businessTimestamp(run.as_of) };
    /** 原有经营快照回执补齐当前轮次的可核验结果编号。 */
    return (db: DatabaseSync, current: Run): string =>
      saveResult(db, current, tool.operation, name, args, { files: [], result: { ...result, coverage } });
  }
  if (kind === "aggregate_dataset" || kind === "compare_periods" || kind === "describe_dataset") {
    const ref = withShopDb(
      /** 在读取缓存前核实本轮工作表和文件版本。 */
      (db: DatabaseSync): ReturnType<typeof datasetRef> => datasetRef(db, authorizedRun(db, token), tool.input.datasetId),
    );
    const material = await analyzeMaterial(run, ref, kind, tool.input, signal);
    /** 保存已核对的计算结果，不把原始数据行带入浏览器。 */
    return (db: DatabaseSync, current: Run): string => saveResult(db, current, kind, name, args, material);
  }
  if (kind === "file") {
    const file = readOriginal(token, tool.input.id);
    if (file.item.mime.startsWith("image/")) {
      /** 图片路径不重新取原件，只返回当前版本在原生输入中的投递事实。 */
      return (db: DatabaseSync, current: Run): string => imageReceipt(db, current, file.item.id);
    }
    const material = await openMaterial(run, file.item, file.bytes(), tool.input.offset ?? 0, signal);
    /** 只为完全写好的工作表发布目录。 */
    return (db: DatabaseSync, current: Run): string => saveResult(db, current, kind, name, args, material);
  }
  const file = kind === "reviews" ? readOriginal(token, tool.input.id) : undefined;
  if (file && !isWorkspaceTable(file.item.mime)) {
    throw new ShopError(415, "请使用 CSV、XLS 或 XLSX 评价表。");
  }
  const { evidence, ...result } = await runField(run, tool, signal, token, file);
  const files = file ? [{ fileId: file.item.id, version: file.item.version }] : [];
  /** 浏览器现场证据与工具回执同一事务提交。 */
  return (db: DatabaseSync, current: Run): string => saveResult(db, current, kind, name, args, { result, files }, evidence);
}

/** 本轮工具资源耗尽时先提交终态，事务外再向调用方报告拒绝。 */
function exhausted(db: DatabaseSync, run: Run): ShopError {
  finish(db, run, { status: "failed", code: "resource_exhausted", text: "本轮可用的处理额度不足，请核对已有结果后分开提问。" });
  return new ShopError(429, "本轮可用的处理额度不足。");
}

/** 地图、搜索与网页读取每次实际发送前重新核权并登记，跳转也占出站次数。 */
function networkMeter(token: string, callId: string, web: boolean): (sent: number, limit: number) => (received: number) => void {
  let sequence = 0;
  /** 并行地图请求按出站顺序区分，响应可以乱序完成。 */
  return (sent: number, limit: number): (received: number) => void => {
    const key = { operation: (web ? "public:" : "map:") + callId, sequence: ++sequence };
    const allowed = writeChat(
      /** 禁止在地图请求之间撤权后继续传输。 */
      (db: DatabaseSync): boolean | ShopError => {
        const run = authorizedRun(db, token);
        if (!checkContextFiles(db, run)) return new ShopError(403, "本轮资料已失效。");
        if (web) {
          if (!publicSearchEnabled()) return new ShopError(403, "已关闭公开检索。");
          const count = db.prepare("SELECT count(*) n FROM b1_run_transfers WHERE run=? AND operation GLOB 'public:*'").get(run.id);
          if (Number(count?.n) >= 12) return new ShopError(429, "本轮公开检索次数已用完，请基于已核实的资料回答。");
        }
        return reserveTransfer(db, run, key, sent, limit) || exhausted(db, run);
      },
    );
    if (allowed instanceof ShopError) throw allowed;
    /** 只有完整返回的同一请求可释放余量。 */
    return (responseBytes: number): void => writeChat(
      /** 晚到响应不得重开已经关闭的业务运行。 */
      (db: DatabaseSync): void => settleTransfer(db, authorizedRun(db, token), key, limit, { responseBytes }),
    );
  };
}

/** 单轮同时进行的异步工具数，已完成的调用不占执行槽。 */
const parallelTools = 4;

/** 本轮工具调用按编号防重放，按不可变输入复用。目录搜索随可见资料变化，仅同一调用重试时复用。 */
export async function runTool(token: string, callId: unknown, tool: RunTool, signal: AbortSignal): Promise<string> {
  if (typeof callId !== "string" || !callId.trim() || callId.length > 200) throw new ShopError(422, "缺少本轮工具调用标识。");
  const web = tool.kind === "public_search" || tool.kind === "public_page";
  if (web && !publicSearchEnabled()) throw new ShopError(403, "已关闭公开检索。");
  signal.throwIfAborted();
  const pending = writeChat(
    /** 每轮已有不可变范围、文件版本和快照，按租约代次隔离调用；进行中的查询拒绝并发重放。 */
    (db: DatabaseSync): Run | string | ShopError => {
      const run = authorizedRun(db, token);
      const operation = tool.kind === "store" ? tool.operation : tool.kind;
      const hash = digest(JSON.stringify([run.attempt, analysisRevision, operation, parameters(run, tool)]));
      const prior = db.prepare("SELECT digest,result FROM b1_run_tools WHERE run=? AND call_id=?").get(run.id, callId);
      if (prior && (hash !== prior.digest || !prior.result)) throw new ShopError(409, "本次工具调用标识已使用。");
      if (!prior) {
        const bytes = Buffer.byteLength(JSON.stringify(tool.input));
        if (bytes > executionLimits.toolInputBytes) throw new ShopError(413, "单次工具参数过大，请分批提交。");
        if (!reserveComputation(db, run, callId, operation, bytes)) return exhausted(db, run);
      }
      const cached = prior ?? (tool.kind !== "search" && tool.kind !== "cite" ?
        db.prepare("SELECT result FROM b1_run_tools WHERE run=? AND digest=? AND (result IS NULL OR result!='') LIMIT 1")
          .get(run.id, hash) : undefined);
      if (cached && !cached.result) throw new ShopError(409, "相同查询正在执行，请等待本轮结果。");
      if (!prior) db.prepare("INSERT INTO b1_run_tools(run,call_id,digest,result) VALUES(?,?,?,?)")
        .run(run.id, callId, hash, cached?.result ?? null);
      if (cached) {
        let text = String(cached.result);
        if (tool.kind === "cite") citeSources(db, run, tool.input.ids);
        else if (tool.kind === "report") text = reportReceipt(db, run, tool.input);
        else if (tool.kind === "proposal") {
          const { proposalId } = z.object({ proposalId: z.uuid() }).parse(JSON.parse(String(cached.result)));
          const card = refreshProposals(db, run.id).find(
            /** 草案状态由经营者确认，复用时仍须核对当前状态。 */
            (item: { id: string }): boolean => item.id === proposalId,
          );
          if (!card) throw new ShopError(410, "草案已失效。");
          text = JSON.stringify({ proposalId, status: card.status });
        } else if (tool.kind !== "method" && tool.kind !== "calculate_metrics") checkReceipt(db, run, text);
        if (!prior) finishComputation(db, run, callId, "cached", text);
        return text;
      }
      const active = db.prepare("SELECT count(*) n FROM b1_run_tools WHERE run=? AND result IS NULL").get(run.id);
      if (Number(active?.n) > parallelTools) throw new ShopError(429, "仍有多个查询在执行，请等待结果。");
      // 检索词只出现在本次对话中，异常日志沿用固定工具名。
      const text = tool.kind !== "area" ? "正在核对" + tool.name
        : "keyword" in tool.input ? "正在检索周边的「" + tool.input.keyword + "」" : "正在查找周边地点";
      publish(db, run, { type: "progress", kind: "tool", text });
      return run;
    },
  );
  if (pending instanceof ShopError) throw pending;
  if (typeof pending === "string") return pending;
  try {
    const commit = await mapTransfer.run(networkMeter(token, callId, web), compute, token, pending, tool, signal);
    signal.throwIfAborted();
    return writeChat(
      /** 停止、失租、转店或撤权均禁止发布。超限时整笔事务回滚，不留下半份依据。 */
      (db: DatabaseSync): string => {
        const current = authorizedRun(db, token);
        const text = commit(db, current);
        finishComputation(db, current, callId, "completed", text);
        db.prepare("UPDATE b1_run_tools SET result=? WHERE run=? AND call_id=?").run(text, current.id, callId);
        return text;
      },
    );
  } catch (error) {
    writeChat(
      /** 失败仍保留调用编号和入参用量，释放未交付的回执空间。 */
      (db: DatabaseSync): void => {
        finishComputation(db, pending, callId, "failed", "");
        db.prepare("UPDATE b1_run_tools SET result='' WHERE run=? AND call_id=? AND result IS NULL").run(pending.id, callId);
      },
    );
    throw error;
  }
}
