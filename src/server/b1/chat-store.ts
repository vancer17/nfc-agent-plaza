/** B1 业务会话、轮次和事件仓储。只在同一 SQLite 写事务中推进状态、发布事件与撤销权限。 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { chatEventSchema, sourceStage, type ChatSource, clientRunSchema, evidenceScopeSchema, type ChatEvent, type ClientRun } from "@/domain/b1/chat";
import { executionLimits } from "@/domain/b1/execution";
import type { HistoryExchange } from "@/domain/b1/history";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { historySchema, requestTitle, transaction } from "./history-store";
import { finishComputation, lifetimeEnd, resourceSchema } from "./run-resources";
import { currentScope } from "./group-scope";
import { discardPendingExports } from "./workspace-purge";

// 存量在途任务没有区分目录和内容。缺少记录时从严保留全部依赖，避免升级扩大既有授权。
const contentColumn = "content INTEGER NOT NULL DEFAULT 1 CHECK(content IN (0,1))";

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
    -- 在途来源只索引事件，不重复保存正文。按首次出现顺序读，终态快照生成后释放。
    CREATE TABLE IF NOT EXISTS b1_active_sources(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, source TEXT NOT NULL,
      seq INTEGER NOT NULL, stage INTEGER NOT NULL, PRIMARY KEY(run,source));
    -- 模型上下文包含的资料版本。原件消失时仍需据此阻断续发，不能级联删除此项或从引用状态反推。
    CREATE TABLE IF NOT EXISTS b1_run_context_files(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, file TEXT NOT NULL, version INTEGER NOT NULL,
      ${contentColumn}, PRIMARY KEY(run,file,version));
    -- 旧库在途任务会先续租再访问工作区，故在调用工作区权限查询前就建好成果依赖表。
    -- 计算成果依赖在原件删除后仍须保留，缺失的原件将阻断所有派生成果的读取。
    CREATE TABLE IF NOT EXISTS b1_analysis_sources(
      item TEXT NOT NULL REFERENCES b1_workspace_items(id) ON DELETE CASCADE,
      source TEXT NOT NULL,version INTEGER NOT NULL,PRIMARY KEY(item,source));
    -- 仅在实际采用门店位置时登记来源版本摘要，不复制坐标和地址。
    CREATE TABLE IF NOT EXISTS b1_run_locations(
      run TEXT PRIMARY KEY REFERENCES b1_runs(id) ON DELETE CASCADE, version TEXT NOT NULL);
    -- 只为可继续的一轮保留来源版本。没有记录的旧会话不能从展示历史推断授权。
    CREATE TABLE IF NOT EXISTS b1_session_context(
      session TEXT PRIMARY KEY REFERENCES b1_sessions(id) ON DELETE CASCADE,
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, files TEXT NOT NULL);
    -- 只有活动尝试或会话最后一次可续运行可持有原生状态。旧运行没有目录键。
    CREATE TABLE IF NOT EXISTS b1_native_states(
      run TEXT PRIMARY KEY REFERENCES b1_runs(id) ON DELETE CASCADE, storage TEXT UNIQUE NOT NULL, catalog TEXT NOT NULL);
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
    -- 主报告的配方、内容校验值和明细编号与业务轮次一一对应，缺件可按配方及已核实回执恢复。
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
  const hasContent = db.prepare("SELECT 1 FROM pragma_table_info('b1_run_context_files') WHERE name='content'");
  if (!hasContent.get()) {
    /** 兼容旧库，在已有写事务中或竞争取得写锁后复查，避免并发添加同一字段。 */
    function upgrade(): void {
      if (!hasContent.get()) db.exec("ALTER TABLE b1_run_context_files ADD COLUMN " + contentColumn);
    }
    if (db.isTransaction) upgrade();
    else transaction(db, upgrade);
  }
  resourceSchema(db);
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

/** 目录项约束续聊。文件内容一旦进入模型或计算环境，还需约束后续成果，重复检索不得降级。 */
export function bindContextFile(
  db: DatabaseSync, run: Run, id: string, version: number, access: "catalog" | "content" = "catalog",
): void {
  db.prepare(`INSERT INTO b1_run_context_files(run,file,version,content) VALUES(?,?,?,?)
    ON CONFLICT(run,file,version) DO UPDATE SET content=1 WHERE excluded.content=1 AND content=0`)
    .run(run.id, id, version, Number(access === "content"));
}

/** 在途来源通过事件序号定位，禁止按资料标题或跨轮查找。 */
const sourceQuery = `SELECT e.payload FROM b1_active_sources s JOIN b1_run_events e
  ON s.run=e.run AND s.seq=e.seq WHERE s.run=?`;

/** 校验单项引用和文件状态时只加载对应版本。归档轮次的索引已释放。 */
export function readSource(db: DatabaseSync, run: Run, id: string): ChatSource | undefined {
  const row = db.prepare(sourceQuery + " AND s.source=?").get(run.id, id);
  if (row) return JSON.parse(String(row.payload)).source;
  return exchange(run).sources?.find(
    /** 已归档的材料仍按不可变编号匹配。 */
    (source: ChatSource): boolean => source.id === id,
  );
}

/** 控制与报告登记只读基础快照，已归档轮次直接使用完整快照。 */
export function exchange(run: Run): HistoryExchange {
  return JSON.parse(run.visible);
}

/** 只在刷新在途历史或提交终态时一次性还原进度和正文。 */
export function liveExchange(db: DatabaseSync, run: Run): HistoryExchange {
  const turn = exchange(run);
  for (const row of db.prepare(sourceQuery + " ORDER BY s.rowid").iterate(run.id)) {
    (turn.sources ??= []).push(JSON.parse(String(row.payload)).source);
  }
  const events = db.prepare(`SELECT payload FROM b1_run_events WHERE run=?
    AND json_extract(payload,'$.type') IN ('delta','progress') ORDER BY seq`);
  for (const row of events.iterate(run.id)) {
    const event: ChatEvent = JSON.parse(String(row.payload));
    if (event.type === "delta") turn.answer += event.text;
    if (event.type === "progress") turn.progress.push({ kind: event.kind, text: event.text });
  }
  return turn;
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
    runId: run.id, sessionId: run.session, requestId: run.request_id, status: run.status === "waiting" ? "failed" : run.status, createdAt: run.created_at,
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
export function append(db: DatabaseSync, run: string, event: Exclude<ChatEvent, { type: "clarification" }>): number {
  const row = db.prepare(`INSERT INTO b1_run_events(run,seq,payload)
    SELECT ?,coalesce(max(seq),0)+1,? FROM b1_run_events WHERE run=? RETURNING seq`)
    .get(run, JSON.stringify(chatEventSchema.parse(event)), run);
  if (!row) throw new ShopError(409, "未能登记本轮事件。");
  return Number(row.seq);
}

/** 高频进度、依据和正文只追加事件，避免长任务每次重写全部历史。 */
export function publish(db: DatabaseSync, run: Run, event: Extract<ChatEvent, { type: "delta" | "progress" | "source" | "evidence" | "noteProposal" }>): void {
  const seq = append(db, run.id, event);
  if (event.type === "source") {
    const { id, stage } = event.source;
    db.prepare(`INSERT INTO b1_active_sources(run,source,seq,stage) VALUES(?,?,?,?)
      ON CONFLICT(run,source) DO UPDATE SET seq=excluded.seq,stage=excluded.stage
      WHERE excluded.stage>=b1_active_sources.stage`)
      .run(run.id, id, seq, stage ? sourceStage.options.indexOf(stage) : -1);
  } else if (event.type === "delta") {
    const changed = db.prepare(`UPDATE b1_run_resources SET answer_chars=answer_chars+?
      WHERE run=? AND answer_chars+?<=?`).run(event.text.length, run.id, event.text.length, executionLimits.answerChars);
    if (!changed.changes) throw new ShopError(413, "回答超过本轮长度限制。");
  } else if (event.type !== "progress") {
    const visible = exchange(run);
    if (event.type === "noteProposal") (visible.noteProposals ??= []).push(event.proposal);
    else (visible.fieldEvidence ??= []).push(event.evidence);
    run.visible = JSON.stringify(visible);
    db.prepare("UPDATE b1_runs SET visible=? WHERE id=?").run(run.visible, run.id);
  }
}

/** 只豁免未取得位置、未发出请求且明确缺地址的空回执。在途、失败或来源不明时仍按临时地图资料处理。 */
export function hasTemporaryMapData(db: DatabaseSync, run: Run): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM b1_run_locations WHERE run=:run
    UNION ALL SELECT 1 FROM b1_run_transfers WHERE run=:run AND operation GLOB 'map:*'
    UNION ALL SELECT 1 FROM b1_run_computations c
      LEFT JOIN b1_run_tools t ON t.run=c.run AND t.call_id=c.call_id
      WHERE c.run=:run AND c.operation IN ('locate','area','place','walk')
        AND (c.operation NOT IN ('locate','area') OR c.ended_ms IS NULL OR
          json_extract(nullif(t.result,''),'$.data.status') IS NOT 'needs_input' OR
          json_extract(nullif(t.result,''),'$.data.locationIssue.code') IS NOT 'missing_address')
    LIMIT 1`).get({ run: run.id }));
}

/** 新运行只能提交回答、失败或停止，历史追问只读。 */
type Outcome =
  | { status: "done"; text: string }
  | { status: "failed"; text: string; code: string }
  | { status: "stopped" };

/** 原子写入终态、可见答案，并使两种凭证立即失效。 */
export function finish(db: DatabaseSync, run: Run, outcome: Outcome): void {
  const visible = liveExchange(db, run);
  const now = new Date();
  visible.elapsedMs = Math.max(0, now.getTime() - Date.parse(run.created_at));
  const delivery = visible.report ? { report: visible.report, turnId: run.turn_id } : {};
  if (visible.report) visible.turnId = run.turn_id;
  if (outcome.status === "done") {
    visible.answer = outcome.text;
    visible.turnId = run.turn_id;
    append(db, run.id, { type: "answer", text: visible.answer, turnId: run.turn_id });
    append(db, run.id, { type: "done", text: visible.answer, turnId: run.turn_id, report: visible.report });
  } else {
    visible.sources = visible.sources?.filter(
      /** 未提交的成果不会进入资料空间，保留已读的原件和经营依据。 */
      (source: ChatSource): boolean => !source.generated,
    );
    visible.error = outcome.status === "stopped" ? "已停止本轮诊断。" : outcome.text;
    visible.errorCode = outcome.status === "stopped" ? "user_stopped" : outcome.code;
    append(db, run.id, { type: "error", ...delivery, text: visible.error, code: visible.errorCode, partialText: visible.answer || undefined });
  }
  const result = db.prepare(`UPDATE b1_runs SET status=?,visible=?,ticket_hash=NULL,tool_hash=NULL,until_ms=0
    WHERE id=? AND attempt=? AND status IN ('accepted','running','stopping')`)
    .run(outcome.status, JSON.stringify(visible), run.id, run.attempt);
  if (!result.changes) throw new ShopError(409, "本轮运行已结束。");
  if (outcome.status !== "done") discardPendingExports(db, run.owner, run.scope, run.session, run.turn_id);
  db.prepare("UPDATE b1_sessions SET status=?,updated_at=?,pending=NULL WHERE id=?").run(
    outcome.status === "done" ? "done" : "interrupted", now.toISOString(), run.session,
  );
  // 从未领取的排队超时没有接触原生线程，保留上一份成功状态和目录。停止、撤权及执行失败仍切断延续。
  const unclaimedTimeout = outcome.status === "failed" && outcome.code === "queue_timeout" &&
    run.status === "accepted" && run.attempt === 0 && run.thread === null && run.native_turn === null;
  if (!unclaimedTimeout) db.prepare("DELETE FROM b1_session_context WHERE session=?").run(run.session);
  if (outcome.status === "done") {
    requestTitle(db, run.session, run.id, now.getTime());
    db.prepare(`INSERT INTO b1_session_context(session,run,files)
      SELECT session,id,(SELECT json_group_array(json_object('id',file,'version',version,'content',content))
        FROM b1_run_context_files WHERE run=r.id)
      FROM b1_runs r WHERE id=? AND (json_extract(input,'$.images') IS NULL OR json_extract(input,'$.imageScope')='session')
        AND json_extract(input,'$.location') IS NULL AND json_extract(input,'$.replyTo') IS NULL
        AND json_extract(input,'$.captureText') IS NULL
        AND NOT EXISTS(SELECT 1 FROM b1_run_results WHERE run=r.id AND operation='supplement'
          AND json_extract(parameters,'$.saveToShop') IS NOT 1)
        AND NOT ?`).run(run.id, Number(hasTemporaryMapData(db, run)));
  }
  db.prepare("DELETE FROM b1_run_locations WHERE run=?").run(run.id);
  db.prepare("DELETE FROM b1_run_context_files WHERE run=?").run(run.id);
  db.prepare("DELETE FROM b1_active_sources WHERE run=?").run(run.id);
  // 进程失联或取消时可能收不到最终回执。只释放经过工具预留的调用，不改写原生执行记录。
  for (const row of db.prepare("SELECT call_id FROM b1_run_tools WHERE run=? AND result IS NULL").all(run.id)) {
    finishComputation(db, run, String(row.call_id), "failed", "");
  }
  db.prepare("DELETE FROM b1_run_tools WHERE run=?").run(run.id);
  db.prepare("DELETE FROM b1_run_datasets WHERE run=?").run(run.id);
}

/** 单轮只允许派发前安全重领。已派发的临时线程不可恢复，保留部分答案并提示重新发起。 */
export function expireRun(db: DatabaseSync, run: Run, now: number): void {
  if (!["accepted", "running", "stopping"].includes(run.status)) return;
  if (!currentScope(db, run.owner, run.scope)) {
    finish(db, run, { status: "failed", code: "scope_changed", text: "门店归属已变更，请刷新后重试。" });
  } else if (run.status === "stopping" && Math.min(run.until_ms, run.deadline_ms) <= now) {
    finish(db, run, { status: "stopped" });
  } else if (run.status === "accepted" && run.deadline_ms <= now) {
    finish(db, run, { status: "failed", code: "queue_timeout", text: "等待执行超时，本轮尚未派发，请稍后重试。" });
  } else if (run.status === "running" && run.until_ms < run.deadline_ms && run.until_ms <= now &&
      (run.thread || run.attempt >= executionLimits.attempts)) {
    finish(db, run, { status: "failed", code: "lease_lost", text: "诊断进程失去连接，请先核对已交付内容再继续。" });
  } else if (run.deadline_ms <= now) {
    const lifetime = run.deadline_ms >= lifetimeEnd(db, run);
    finish(db, run, { status: "failed", code: lifetime ? "lifetime" : "idle_timeout",
      text: lifetime ? "本轮已达到运行时长上限，请核对已有结果后分开提问。" : "诊断长时间没有新进展，已中止。请核对已有结果后重试。" });
  }
}
