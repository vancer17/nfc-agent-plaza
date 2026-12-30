/** B1 运行资源账。所有预留、结算与授权检查共用业务写事务，按可执行的字节预算保护，不估算供应商账单。 */
import type { DatabaseSync } from "node:sqlite";
import { beijingOffsetMs } from "@/domain/b1/evidence";
import { copyLimits, executionLimits, type RunReport } from "@/domain/b1/execution";
import { ShopError } from "@/server/shops/http";
import type { Run } from "./chat-store";

/** 工作台的资源边界。传输额度按编码后的真实请求和解码后的响应体计算。 */
export const runLimits = {
  /** 受理后等待执行槽的时间。 */
  queueMs: 120_000,
  /** 续租只保持执行权，不能代表业务推进。 */
  leaseMs: 15_000,
  /** 大于最长的单次工具请求，防止进程存活但回合不再工作。 */
  idleMs: 120_000,
  /** 单轮模型与地图的在途预留和实际传输共用的容量。 */
  transferBytes: 128 * 1024 * 1024,
  /** 同库北京时间自然日的总传输保护，独立于业务受理额度。 */
  dailyBytes: 2 * 1024 * 1024 * 1024,
  /** 单轮工具参数和回执占用，不含表格原件和独立归档文件。 */
  toolBytes: 16 * 1024 * 1024,
} as const;

/** 单轮资源随业务记录回收。同库日累计独立保留，删除会话不返还已经使用的额度。 */
export function resourceSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS b1_run_resources(
      run TEXT PRIMARY KEY REFERENCES b1_runs(id) ON DELETE CASCADE, started_ms INTEGER NOT NULL, answer_chars INTEGER NOT NULL DEFAULT 0,
      transfer_bytes INTEGER NOT NULL DEFAULT 0, tool_bytes INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS b1_transfer_days(day TEXT PRIMARY KEY, bytes INTEGER NOT NULL);
    -- 模型按包、地图按业务调用及其实际出站序号记录。未取得完整响应时保留预留，用量未知不记作零。
    CREATE TABLE IF NOT EXISTS b1_run_transfers(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL,
      operation TEXT NOT NULL, sequence INTEGER NOT NULL, day TEXT NOT NULL, sent_ms INTEGER NOT NULL,
      reserved_bytes INTEGER NOT NULL, settled_ms INTEGER, response_bytes INTEGER, input_tokens INTEGER, output_tokens INTEGER,
      PRIMARY KEY(run,attempt,operation,sequence));
    -- 临时工具回执随终态清理，只保留可核对的计量与执行时间，不复制入参和结果。
    CREATE TABLE IF NOT EXISTS b1_run_computations(
      run TEXT NOT NULL REFERENCES b1_runs(id) ON DELETE CASCADE, attempt INTEGER NOT NULL, call_id TEXT NOT NULL,
      operation TEXT NOT NULL, started_ms INTEGER NOT NULL, input_bytes INTEGER NOT NULL,
      ended_ms INTEGER, outcome TEXT, output_bytes INTEGER, PRIMARY KEY(run,attempt,call_id));
    CREATE INDEX IF NOT EXISTS b1_pending_tools ON b1_run_tools(run) WHERE result IS NULL;
    CREATE INDEX IF NOT EXISTS b1_run_tool_cache ON b1_run_tools(run,digest);
  `);
}

/** 领取与安全重领使用相同的首次启动时间，重新领取不能重置基础设施保护。 */
export function startResources(db: DatabaseSync, run: Run, now: number): number {
  db.prepare("INSERT OR IGNORE INTO b1_run_resources(run,started_ms) VALUES(?,?)").run(run.id, now);
  return Math.min(now + runLimits.idleMs, lifetimeEnd(db, run));
}

/** 进程最长占用与无进展截止分别判断，旧版本在途运行没有资源记录时沿用已保存的到期时间。 */
export function lifetimeEnd(db: DatabaseSync, run: Run): number {
  const row = db.prepare("SELECT started_ms FROM b1_run_resources WHERE run=?").get(run.id);
  return row ? Number(row.started_ms) + executionLimits.lifetimeMs : run.deadline_ms;
}

/** 只有已确认的模型响应、可见正文或工具完成才能延长无进展期限，失效租约永不复活。 */
export function recordProgress(db: DatabaseSync, run: Run): void {
  const now = Date.now();
  db.prepare(`UPDATE b1_runs SET deadline_ms=? WHERE id=? AND attempt=? AND status='running'
    AND deadline_ms>? AND until_ms>?`).run(Math.min(now + runLimits.idleMs, lifetimeEnd(db, run)), run.id, run.attempt, now, now);
}

/** 出站身份由受信代理或正在执行的地图工具签发。同一业务动作可能有多次真实外发。 */
interface Transfer {
  operation: string;
  sequence: number;
}

/** 传输预留和接近上限时的余额使用同一北京时间自然日。 */
function transferDay(now: number): string {
  return new Date(now + beijingOffsetMs).toISOString().slice(0, 10);
}

/** 一项展示文案只发一个小请求。按整包上限计入当日传输，不占用店主的诊断次数。 */
export function reserveCopyTransfer(db: DatabaseSync, now: number): boolean {
  const bytes = copyLimits.requestBytes + copyLimits.responseBytes;
  return db.prepare(`INSERT INTO b1_transfer_days(day,bytes) VALUES(?,?)
    ON CONFLICT(day) DO UPDATE SET bytes=bytes+excluded.bytes WHERE bytes+excluded.bytes<=?`)
    .run(transferDay(now),bytes,runLimits.dailyBytes).changes === 1;
}

/** 在模型响应结算时按已知事实提示资源余量。只披露本轮可用容量，不透露其他经营者用量或估算剩余次数。 */
export function resourceHint(db: DatabaseSync, run: Run): string | undefined {
  const now = Date.now();
  const row = db.prepare(`SELECT started_ms,tool_bytes,transfer_bytes,coalesce(d.bytes,0) daily,
    (SELECT body_bytes-image_bytes FROM b1_run_packets WHERE run=r.run AND attempt=? ORDER BY sequence DESC LIMIT 1) context
    FROM b1_run_resources r LEFT JOIN b1_transfer_days d ON d.day=? WHERE r.run=?`)
    .get(run.attempt, transferDay(now), run.id);
  if (!row) return;
  const transfer = Math.min(runLimits.transferBytes - Number(row.transfer_bytes), runLimits.dailyBytes - Number(row.daily));
  const tools = runLimits.toolBytes - Number(row.tool_bytes);
  const time = Math.max(0, Number(row.started_ms) + executionLimits.lifetimeMs - now);
  const hints: string[] = [];
  if (transfer < 2 * (executionLimits.responseBytes + executionLimits.imageBytes + executionLimits.requestBytes)) {
    hints.push("可用传输 " + transfer + " 字节，出站前需预留响应 " + executionLimits.responseBytes + " 字节");
  }
  if (tools < 2 * (executionLimits.toolInputBytes + executionLimits.receiptBytes)) hints.push("工具可用 " + tools + " 字节");
  if (time < 2 * executionLimits.upstreamMs) hints.push("最长剩余 " + Math.floor(time / 1000) + " 秒");
  if (Number(row.context) > executionLimits.requestBytes - 2 * executionLimits.receiptBytes) {
    hints.push("上次非图像请求占 " + row.context + "/" + executionLimits.requestBytes + " 字节");
  }
  if (hints.length) return "上次模型响应结算时，" + hints.join("，") + "。";
}

/** 发送前按完整请求体与可接收响应上限原子准入。额度不足时不写发送事实。 */
export function reserveTransfer(
  db: DatabaseSync, run: Run, key: Transfer, requestBytes: number, responseLimit: number,
): boolean {
  const now = Date.now(), day = transferDay(now);
  const bytes = requestBytes + responseLimit;
  const room = db.prepare(`SELECT 1 FROM b1_run_resources WHERE run=? AND transfer_bytes+?<=?
    AND coalesce((SELECT bytes FROM b1_transfer_days WHERE day=?),0)+?<=?`)
    .get(run.id, bytes, runLimits.transferBytes, day, bytes, runLimits.dailyBytes);
  if (!room) return false;
  db.prepare(`INSERT INTO b1_run_transfers(run,attempt,operation,sequence,day,sent_ms,reserved_bytes)
    VALUES(?,?,?,?,?,?,?)`).run(run.id, run.attempt, key.operation, key.sequence, day, now, bytes);
  db.prepare("UPDATE b1_run_resources SET transfer_bytes=transfer_bytes+? WHERE run=?").run(bytes, run.id);
  db.prepare(`INSERT INTO b1_transfer_days(day,bytes) VALUES(?,?)
    ON CONFLICT(day) DO UPDATE SET bytes=bytes+excluded.bytes`).run(day, bytes);
  return true;
}

/** 结算只退回未用的响应预留，按原发送日期对账。完整事件流缺少单包 Token 时仍能证明传输字节。 */
export function settleTransfer(
  db: DatabaseSync, run: Run, key: Transfer, responseLimit: number,
  actual: { responseBytes: number; input?: number; output?: number },
): void {
  const unused = responseLimit - actual.responseBytes;
  if (unused < 0 || actual.responseBytes < 0 || (actual.input === undefined) !== (actual.output === undefined)) {
    throw new ShopError(409, "出站用量回执无效。");
  }
  const row = db.prepare(`UPDATE b1_run_transfers SET response_bytes=?,input_tokens=?,output_tokens=?,settled_ms=?
    WHERE run=? AND attempt=? AND operation=? AND sequence=? AND settled_ms IS NULL RETURNING day`)
    .get(actual.responseBytes, actual.input ?? null, actual.output ?? null, Date.now(), run.id, run.attempt, key.operation, key.sequence);
  if (!row) throw new ShopError(409, "未找到待结算的出站请求。");
  db.prepare("UPDATE b1_transfer_days SET bytes=bytes-? WHERE day=?").run(unused, row.day);
  db.prepare("UPDATE b1_run_resources SET transfer_bytes=transfer_bytes-? WHERE run=?").run(unused, run.id);
  recordProgress(db, run);
}

/** 只有同一尝试已获上游确认的模型请求可以提交单包用量。累计用量另存，不再次相加。 */
export function settleModel(db: DatabaseSync, run: Run, event: Extract<RunReport, { kind: "settled" }>): void {
  if (!db.prepare("SELECT received FROM b1_run_packets WHERE run=? AND attempt=? AND sequence=?")
    .get(run.id, run.attempt, event.sequence)?.received) throw new ShopError(409, "该模型请求尚未确认接收。");
  settleTransfer(db, run, { operation: "model", sequence: event.sequence }, executionLimits.responseBytes, event);
  db.prepare(`UPDATE b1_runs SET (input_tokens,output_tokens)=(
    SELECT sum(input_tokens),sum(output_tokens) FROM b1_run_transfers
    WHERE run=? AND attempt=? AND operation='model' AND settled_ms IS NOT NULL)
    WHERE id=? AND EXISTS(SELECT 1 FROM b1_native_states WHERE run=?)`).run(run.id, run.attempt, run.id, run.id);
}

/** 未知结果保留在账上，不以新请求或终答覆盖未完成的计量。 */
export function pendingModel(db: DatabaseSync, run: Run): boolean {
  return Boolean(db.prepare(`SELECT settled_ms IS NULL pending FROM b1_run_transfers WHERE run=? AND attempt=?
    AND operation='model' ORDER BY sequence DESC LIMIT 1`)
    .get(run.id, run.attempt)?.pending);
}

/** 工具执行前按实际参数与回执上限预留空间。同一调用编号的重放由上层幂等检查拦截。 */
export function reserveComputation(
  db: DatabaseSync, run: Run, callId: string, operation: string, bytes: number,
): boolean {
  const reserved = bytes + executionLimits.receiptBytes;
  if (!db.prepare(`UPDATE b1_run_resources SET tool_bytes=tool_bytes+? WHERE run=? AND tool_bytes+?<=?`)
    .run(reserved, run.id, reserved, runLimits.toolBytes).changes) return false;
  db.prepare(`INSERT INTO b1_run_computations(run,attempt,call_id,operation,started_ms,input_bytes)
    VALUES(?,?,?,?,?,?)`).run(run.id, run.attempt, callId, operation, Date.now(), bytes);
  return true;
}

/** 在同一写事务中为经营查询、资料装载和成果交付占用执行位。命中缓存只计实际用量。 */
export function trackTool(db: DatabaseSync, run: Run, callId: string, hash: string, cached?: string): void {
  if (cached === undefined) {
    const active = db.prepare("SELECT count(*) n FROM b1_run_tools WHERE run=? AND result IS NULL").get(run.id);
    if (Number(active?.n) >= 4) throw new ShopError(429, "仍有多个查询在执行，请等待结果。");
  }
  db.prepare("INSERT INTO b1_run_tools(run,call_id,digest,result) VALUES(?,?,?,?)").run(run.id, callId, hash, cached ?? null);
}

/** 按业务操作号登记耗时和实际回执大小。缓存复用单列，重复回执不再次扣减。 */
export function finishComputation(
  db: DatabaseSync, run: Run, callId: string, outcome: "completed" | "cached" | "failed", text: string,
): void {
  const bytes = Buffer.byteLength(text);
  if (bytes > executionLimits.receiptBytes) throw new ShopError(413, "结果过多，请缩小查询范围。");
  const changed = db.prepare(`UPDATE b1_run_computations SET ended_ms=?,outcome=?,output_bytes=?
    WHERE run=? AND attempt=? AND call_id=? AND ended_ms IS NULL`).run(Date.now(), outcome, bytes, run.id, run.attempt, callId);
  if (!changed.changes) return;
  db.prepare("UPDATE b1_run_resources SET tool_bytes=tool_bytes-? WHERE run=?").run(executionLimits.receiptBytes - bytes, run.id);
  db.prepare("UPDATE b1_run_tools SET result=? WHERE run=? AND call_id=? AND result IS NULL")
    .run(outcome === "failed" ? "" : text, run.id, callId);
  if (outcome !== "failed") recordProgress(db, run);
}
