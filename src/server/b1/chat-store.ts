/** B1 业务会话、轮次和事件仓储。只在同一 SQLite 写事务中推进状态、发布事件与撤销权限。 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { chatEventSchema, mergeChatSource, clientRunSchema, evidenceScopeSchema, type ChatEvent, type Clarification, type ClientRun } from "@/domain/b1/chat";
import { executionLimits } from "@/domain/b1/execution";
import type { HistoryExchange } from "@/domain/b1/history";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { historySchema, transaction } from "./history-store";
import { currentScope } from "./group-scope";

/** 保留独立工作簿及管理表。业务会话不引用旧 Host 线程，也不导入旧任务。 */
export function chatSchema(db: DatabaseSync): void {
  historySchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS b1_sessions(
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, scope TEXT NOT NULL, shops TEXT NOT NULL,
      period TEXT NOT NULL, as_of TEXT NOT NULL, title TEXT NOT NULL, updated_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('running','done','waiting','interrupted')), pending TEXT);
    CREATE INDEX IF NOT EXISTS b1_sessions_scope ON b1_sessions(owner,scope,updated_at);
    CREATE TABLE IF NOT EXISTS b1_runs(
      seq INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, session TEXT NOT NULL REFERENCES b1_sessions(id) ON DELETE CASCADE,
      owner TEXT NOT NULL, scope TEXT NOT NULL, request_id TEXT NOT NULL, turn_id TEXT NOT NULL UNIQUE,
      digest TEXT NOT NULL, input TEXT NOT NULL, created_at TEXT NOT NULL, visible TEXT NOT NULL, status TEXT NOT NULL,
      attempt INTEGER NOT NULL DEFAULT 0, ticket_hash TEXT, tool_hash TEXT UNIQUE, until_ms INTEGER NOT NULL DEFAULT 0,
      deadline_ms INTEGER NOT NULL DEFAULT 0, thread TEXT, native_turn TEXT, input_tokens INTEGER, output_tokens INTEGER,
      UNIQUE(owner,scope,request_id));
    CREATE INDEX IF NOT EXISTS b1_runs_session ON b1_runs(session,seq);
    CREATE INDEX IF NOT EXISTS b1_runs_poll ON b1_runs(status,until_ms);
    CREATE INDEX IF NOT EXISTS b1_runs_owner_active ON b1_runs(owner,until_ms) WHERE status IN ('running','stopping');
    CREATE UNIQUE INDEX IF NOT EXISTS b1_runs_active ON b1_runs(session) WHERE status IN ('accepted','running','stopping');
    CREATE TABLE IF NOT EXISTS b1_run_events(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, seq INTEGER NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(run,seq));
    CREATE TABLE IF NOT EXISTS b1_run_receipts(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL, event_key INTEGER NOT NULL,
      digest TEXT NOT NULL, PRIMARY KEY(run,attempt,event_key));
    -- 每次尝试按最终文件序号留存标准图像摘要和编码字节数，失败项没有摘要。原件仍由资料库管理。
    CREATE TABLE IF NOT EXISTS b1_run_images(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL,
      position INTEGER NOT NULL, digest TEXT, bytes INTEGER NOT NULL, PRIMARY KEY(run,attempt,position));
    -- 每包单独记账。只有接收方响应成功才可登记送达，续答的重复字节不去重。
    CREATE TABLE IF NOT EXISTS b1_run_packets(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL,
      sequence INTEGER NOT NULL, body_bytes INTEGER NOT NULL, image_bytes INTEGER NOT NULL,
      received INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run,attempt,sequence));
    CREATE TABLE IF NOT EXISTS b1_run_tools(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, call_id TEXT NOT NULL, digest TEXT NOT NULL,
      result TEXT, PRIMARY KEY(run,call_id));
    -- 临时页签仅在本次尝试内有效，文件内容位于工作台的私有临时目录。
    CREATE TABLE IF NOT EXISTS b1_run_datasets(
      id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE,
      file_id TEXT NOT NULL, version INTEGER NOT NULL, sheet TEXT NOT NULL, UNIQUE(run,file_id,sheet));
    -- 结果保留版本化的计算参数、口径、实际覆盖及不可变来源，与会话一起删除。
    CREATE TABLE IF NOT EXISTS b1_run_results(
      id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE,
      operation TEXT NOT NULL, revision INTEGER NOT NULL, parameters TEXT NOT NULL, receipt TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS b1_results_run ON b1_run_results(run);
    -- 主报告的配方、内容校验值和明细编号与业务轮次一一对应，缺件可按已引用的结果恢复。
    CREATE TABLE IF NOT EXISTS b1_run_reports(
      run TEXT PRIMARY KEY REFERENCES b1_runs(id) ON DELETE CASCADE, recipe TEXT NOT NULL,
      version INTEGER NOT NULL, summary TEXT NOT NULL, html_id TEXT NOT NULL UNIQUE, html_digest TEXT NOT NULL,
      workbook_id TEXT UNIQUE, workbook_digest TEXT);
    -- 现场证据与引用独立于展示文案，凭证回收后仍可通过授权会话核验。
    CREATE TABLE IF NOT EXISTS b1_run_evidence(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, id TEXT NOT NULL, payload TEXT NOT NULL,
      PRIMARY KEY(run,id));
    CREATE TABLE IF NOT EXISTS b1_run_citations(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, source TEXT NOT NULL,
      PRIMARY KEY(run,source));`);
}

/** 一次原子变更的连接范围。只接收同步仓储操作，不跨网络请求持有锁。 */
export function writeChat<T>(change: (db: DatabaseSync) => T): T {
  return withShopDb(
    /** 先按现有建表机制准备结构，再开启写事务。 */
    (db: DatabaseSync): T => {
      chatSchema(db);
      return transaction(db,
        /** 将本次变更绑定到已获取写锁的同一连接。 */
        (): T => change(db),
      );
    },
  );
}

/** 不落库执行票据和工具密钥原文，重复请求通过内容摘要核对。 */
export function digest(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/** 受理、执行和权限校验需要的固定字段。原生编号不进入可见回执。 */
const rowSchema = z.object({
  id: z.uuid(), session: z.uuid(), owner: z.string(), scope: z.string(), turn_id: z.uuid(),
  request_id: z.uuid(), created_at: z.string(), input: z.string(), visible: z.string(),
  status: clientRunSchema.shape.status, attempt: z.int(), until_ms: z.int(), deadline_ms: z.int(),
  ticket_hash: z.string().nullable(), thread: z.string().nullable(), native_turn: z.string().nullable(),
  period: z.enum(["week", "lastWeek"]), as_of: z.string(), shops: z.string(),
});
/** 已读入的业务轮次与所属会话。 */
export type Run = z.infer<typeof rowSchema>;

/** 仅通过内部编号读取轮次，调用方另行核验用户范围或服务票据。 */
export function readRun(db: DatabaseSync, id: string): Run {
  const row = db.prepare(`SELECT r.id,r.session,r.owner,r.scope,r.turn_id,r.request_id,r.created_at,r.input,r.visible,
    r.status,r.attempt,r.until_ms,r.deadline_ms,r.ticket_hash,r.thread,r.native_turn,s.period,s.as_of,s.shops
    FROM b1_runs r JOIN b1_sessions s ON s.id=r.session AND s.owner=r.owner AND s.scope=r.scope WHERE r.id=?`).get(id);
  if (!row) throw new ShopError(404, "未找到当前门店的诊断轮次。");
  return rowSchema.parse(row);
}

/** 仅读取本模块写入的可见记录，不接受客户端或执行进程提交的历史对象。 */
export function exchange(run: Run): HistoryExchange {
  return JSON.parse(run.visible);
}

/** 从持久化输入只投影本次可用的目标，避免把内部处理标识和原始回答带回草稿。 */
const recoveryGoal = clientRunSchema.pick({ original: true }).extend({
  images: z.array(z.object({ id: z.uuid() })).optional(),
}).strip();

/** 从已提交的业务轮次派生浏览器受理和恢复视图。 */
export function clientView(run: Run): ClientRun {
  const turn = exchange(run);
  const { original, images } = recoveryGoal.parse(JSON.parse(run.input));
  return clientRunSchema.parse({
    runId: run.id, sessionId: run.session, requestId: run.request_id, status: run.status, createdAt: run.created_at,
    question: turn.question, original, evidenceScope: evidenceScopeSchema.parse(turn.evidenceScope),
    supplement: turn.supplement, skipped: turn.skipped, attachmentsOnly: turn.attachmentsOnly, workspaceFileIds: turn.workspaceFileIds ?? [],
    imageFileIds: ["accepted", "running", "stopping"].includes(run.status) ? images?.map(
      /** 恢复在途许可的文件清单，不返回版本摘要。 */
      (image: { id: string }): string => image.id,
    ) : undefined,
    ...(run.status === "done" || turn.report ? { turnId: run.turn_id } : {}),
  });
}

/** 已授权的业务事件按运行内连续序号发布，协议序号不混入业务数据。 */
export function append(db: DatabaseSync, run: string, event: ChatEvent): void {
  db.prepare(`INSERT INTO b1_run_events(run,seq,payload)
    SELECT ?,coalesce(max(seq),0)+1,? FROM b1_run_events WHERE run=?`)
    .run(run, JSON.stringify(chatEventSchema.parse(event)), run);
}

/** 进度、依据和正文按同一事件投影到历史，刷新后可见内容与事件回放一致。 */
export function publish(db: DatabaseSync, run: Run, event: Extract<ChatEvent, { type: "delta" | "progress" | "source" | "evidence" | "noteProposal" }>): void {
  const visible = exchange(run);
  if (event.type === "delta") {
    if (visible.answer.length + event.text.length > 32768) throw new ShopError(413, "回答超过本轮长度限制。");
    visible.answer += event.text;
  } else if (event.type === "progress") {
    visible.progress.push({ kind: event.kind, text: event.text });
  } else if (event.type === "noteProposal") {
    (visible.noteProposals ??= []).push(event.proposal);
  } else if (event.type === "evidence") {
    (visible.fieldEvidence ??= []).push(event.evidence);
  } else {
    visible.sources = mergeChatSource(visible.sources, event.source);
  }
  run.visible = JSON.stringify(visible);
  db.prepare("UPDATE b1_runs SET visible=? WHERE id=?").run(run.visible, run.id);
  append(db, run.id, event);
}

/** 终态只能由业务事务提交一次，追问是本次运行的终点。 */
type Outcome =
  | { status: "waiting"; text: string; question: Clarification }
  | { status: "done"; text: string }
  | { status: "failed"; text: string; code: string }
  | { status: "stopped" };

/** 原子写入终态、可见答案和待答事项，并使两种凭证立即失效。 */
export function finish(db: DatabaseSync, run: Run, outcome: Outcome): void {
  const visible = exchange(run);
  const now = new Date();
  visible.elapsedMs = Math.max(0, now.getTime() - Date.parse(run.created_at));
  const delivery = visible.report ? { report: visible.report, turnId: run.turn_id } : {};
  if (visible.report) visible.turnId = run.turn_id;
  if (outcome.status === "done") {
    visible.answer = outcome.text;
    visible.turnId = run.turn_id;
    append(db, run.id, { type: "answer", text: visible.answer, turnId: run.turn_id });
    append(db, run.id, { type: "done", text: visible.answer, turnId: run.turn_id, report: visible.report });
  } else if (outcome.status === "waiting") {
    visible.answer = outcome.text;
    visible.clarification = outcome.question;
    append(db, run.id, { type: "clarification", ...delivery, text: outcome.text, ...outcome.question });
  } else {
    visible.error = outcome.status === "stopped" ? "已停止本轮诊断。" : outcome.text;
    visible.errorCode = outcome.status === "stopped" ? "user_stopped" : outcome.code;
    append(db, run.id, { type: "error", ...delivery, text: visible.error, code: visible.errorCode, partialText: visible.answer || undefined });
  }
  const result = db.prepare(`UPDATE b1_runs SET status=?,visible=?,ticket_hash=NULL,tool_hash=NULL,until_ms=0
    WHERE id=? AND attempt=? AND status IN ('accepted','running','stopping')`)
    .run(outcome.status, JSON.stringify(visible), run.id, run.attempt);
  if (!result.changes) throw new ShopError(409, "本轮运行已结束。");
  db.prepare("UPDATE b1_sessions SET status=?,updated_at=?,pending=? WHERE id=?").run(
    outcome.status === "done" || outcome.status === "waiting" ? outcome.status : "interrupted", now.toISOString(),
    outcome.status === "waiting" ? JSON.stringify(outcome.question) : null, run.session,
  );
  db.prepare("DELETE FROM b1_run_tools WHERE run=?").run(run.id);
  db.prepare("DELETE FROM b1_run_datasets WHERE run=?").run(run.id);
}

/** 单轮只允许派发前安全重领。已派发的临时线程不可恢复，保留部分答案并提示重新发起。 */
export function expireRun(db: DatabaseSync, run: Run, now: number): void {
  if (!["accepted", "running", "stopping"].includes(run.status)) return;
  if (!currentScope(db, run.owner, run.scope)) {
    finish(db, run, { status: "failed", code: "scope_changed", text: "门店归属已变更，请刷新后重试。" });
  } else if (run.status === "stopping" && run.until_ms <= now) {
    finish(db, run, { status: "stopped" });
  } else if (run.deadline_ms <= now || (run.status === "running" && run.until_ms <= now && (run.thread || run.attempt >= executionLimits.attempts))) {
    finish(db, run, { status: "failed", code: run.deadline_ms <= now ? "timeout" : "lease_lost",
      text: "执行已中断，已有内容已保留，请核对后重新提问。" });
  }
}
