/** B1 会话业务工具。凭证绑定单次运行，查询前、异步完成后及缓存命中时复查授权，禁止按问句推断权限。 */
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { businessTimestamp, diagnosisWindows, type B1Window } from "@/domain/b1/evidence";
import { executionLimits } from "@/domain/b1/execution";
import { workspaceMimes } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { askSchema, contextSchema, createClarification, hasSelectedTable } from "./chat-input";
import { digest, finish, publish, writeChat, type Run } from "./chat-store";
import { aggregateDatasetSchema, comparePeriodsSchema, describeDatasetSchema } from "./dataset";
import { datasetDefaults, datasetResultSchema } from "./dataset-schema";
import { isGroupScope } from "./group-scope";
import { proposalSchema, proposeNote, refreshProposals } from "./note-proposals";
import type { ReportInput } from "./report-generate";
import { prepareReport, reportReceipt } from "./run-report";
import { imageReceipt } from "./run-images";
import { runField, type FieldTool } from "./run-field";
import {
  analyzeMaterial, datasetRef, openMaterial, openSchema, readOriginal, searchMaterials, searchSchema,
} from "./run-materials";
import { analysisRevision, checkReceipt, citeSchema, citeSources, saveResult, searchResult } from "./run-results";
import { authorizedRun, prepareSnapshot } from "./run-snapshot";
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
  skip: boolean;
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
      return { store, single, tables, skip: input.skip, proposals: store && single && !input.skip && !input.attachmentsOnly };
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
  | { kind: "method"; input: z.infer<typeof methodSchema> }
  | { kind: "cite"; input: z.infer<typeof citeSchema> }
  | { kind: "ask"; input: z.infer<typeof askSchema> }
  | { kind: "proposal"; input: z.infer<typeof proposalSchema> }
  | { kind: "report"; input: ReportInput }
  | FieldTool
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
  if (kind === "ask") throw new ShopError(409, "追问已结束本轮。");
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
  if (file && file.item.mime !== workspaceMimes[".csv"] && file.item.mime !== workspaceMimes[".xlsx"]) {
    throw new ShopError(415, "请使用 CSV 或 XLSX 评价表。");
  }
  const { evidence, ...result } = await runField(run, tool, signal, token, file);
  const files = file ? [{ fileId: file.item.id, version: file.item.version }] : [];
  /** 浏览器现场证据与工具回执同一事务提交。 */
  return (db: DatabaseSync, current: Run): string => saveResult(db, current, kind, name, args, { result, files }, evidence);
}

/** 本轮工具调用按编号防重放，按不可变输入复用。目录搜索随可见资料变化，仅同一调用重试时复用。 */
export async function runTool(token: string, callId: unknown, tool: RunTool, signal: AbortSignal): Promise<string> {
  if (typeof callId !== "string" || !callId.trim() || callId.length > 200) throw new ShopError(422, "缺少本轮工具调用标识。");
  signal.throwIfAborted();
  const pending = writeChat(
    /** 每轮已有不可变范围、文件版本和快照，按租约代次隔离调用；进行中的查询拒绝并发重放。 */
    (db: DatabaseSync): Run | string => {
      const run = authorizedRun(db, token);
      const operation = tool.kind === "store" ? tool.operation : tool.kind;
      const hash = digest(JSON.stringify([run.attempt, analysisRevision, operation, parameters(run, tool)]));
      const prior = db.prepare("SELECT digest,result FROM b1_run_tools WHERE run=? AND call_id=?").get(run.id, callId);
      if (prior && (hash !== prior.digest || !prior.result)) throw new ShopError(409, "本次工具调用标识已使用。");
      if (!prior && Number(db.prepare("SELECT count(*) n FROM b1_run_tools WHERE run=?").get(run.id)?.n) >= executionLimits.tools) {
        throw new ShopError(429, "本轮工具调用已达上限。");
      }
      if (tool.kind === "ask") {
        if (contextSchema.parse(JSON.parse(run.input)).skip) throw new ShopError(403, "经营者已跳过追问。");
        finish(db, run, { status: "waiting", question: createClarification(tool.input), text: tool.input.title });
        return "问题已提交，等待经营者补充。";
      }
      const cached = prior ?? (tool.kind !== "search" && tool.kind !== "cite" ?
        db.prepare("SELECT result FROM b1_run_tools WHERE run=? AND digest=? AND (result IS NULL OR result!='') LIMIT 1")
          .get(run.id, hash) : undefined);
      if (cached && !cached.result) throw new ShopError(409, "相同查询正在执行，请等待本轮结果。");
      if (!prior) db.prepare("INSERT INTO b1_run_tools(run,call_id,digest,result) VALUES(?,?,?,?)")
        .run(run.id, callId, hash, cached?.result ?? null);
      if (cached) {
        if (tool.kind === "cite") return citeSources(db, run, tool.input.ids);
        if (tool.kind === "report") return reportReceipt(db, run, tool.input);
        if (tool.kind === "proposal") {
          const { proposalId } = z.object({ proposalId: z.uuid() }).parse(JSON.parse(String(cached.result)));
          for (const card of refreshProposals(db, run.id)) {
            if (card.id === proposalId) return JSON.stringify({ proposalId, status: card.status });
          }
          throw new ShopError(410, "草案已失效。");
        }
        if (tool.kind !== "method") checkReceipt(db, run, String(cached.result));
        return String(cached.result);
      }
      publish(db, run, { type: "progress", kind: "tool", text: "正在核对" + tool.name });
      return run;
    },
  );
  if (typeof pending === "string") return pending;
  try {
    const commit = await compute(token, pending, tool, signal);
    signal.throwIfAborted();
    return writeChat(
      /** 停止、失租、转店或撤权均禁止发布。超限时整笔事务回滚，不留下半份依据。 */
      (db: DatabaseSync): string => {
        const current = authorizedRun(db, token);
        const text = commit(db, current);
        if (Buffer.byteLength(text) > executionLimits.receiptBytes) throw new ShopError(413, "结果过多，请缩小查询范围。");
        db.prepare("UPDATE b1_run_tools SET result=? WHERE run=? AND call_id=?").run(text, current.id, callId);
        return text;
      },
    );
  } catch (error) {
    writeChat(
      /** 失败调用仍计入上限，允许新调用编号纠正参数或重试，旧编号不能改参。 */
      (db: DatabaseSync): void => {
        db.prepare("UPDATE b1_run_tools SET result='' WHERE run=? AND call_id=? AND result IS NULL").run(pending.id, callId);
      },
    );
    throw error;
  }
}
