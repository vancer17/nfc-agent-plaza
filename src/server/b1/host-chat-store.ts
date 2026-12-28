/** 原生会话授权映射，以及工作台实际发送和展示的逐轮记录。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { B1Period } from "@/domain/b1/evidence";
import type { HistoryExchange, HistoryStatus } from "@/domain/b1/history";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { reserveTitle,startNaming } from "./history-title";
import type { PendingClarification } from "./host-chat-events";

export interface HostScope { owner: string; shop: string; datasource: string; period: B1Period; asOf?: string }
export interface HostThread {
  workerTicket?:string; id: string; upstream: string; active: string; asOf: string; lease: string; pending: PendingClarification | null;
}
/** 在门店库中建立会话及从属表。经营授权每会话仅保存一份摘要，追问通过原生任务和问题 ID 共同绑定。 */
export function historySchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_host_sessions (
    id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop TEXT NOT NULL REFERENCES shops(id), datasource TEXT NOT NULL,
    period TEXT NOT NULL, as_of TEXT NOT NULL, upstream TEXT NOT NULL, active TEXT NOT NULL DEFAULT '',
    pending TEXT, lease TEXT NOT NULL DEFAULT '', until_ms INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS b1_session_owner ON b1_host_sessions(owner,shop,datasource);
    CREATE TABLE IF NOT EXISTS b1_store_access (
      session TEXT PRIMARY KEY REFERENCES b1_host_sessions(id) ON DELETE CASCADE,
      token_hash TEXT NOT NULL UNIQUE, lease TEXT NOT NULL, worker_ticket TEXT,
      restricted INTEGER NOT NULL CHECK(restricted IN (0,1)), waiting_native TEXT, waiting_id TEXT);
    CREATE TABLE IF NOT EXISTS b1_history_meta (
      session TEXT PRIMARY KEY REFERENCES b1_host_sessions(id), title TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'empty', legacy INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS b1_history_turns (
      seq INTEGER PRIMARY KEY, session TEXT NOT NULL REFERENCES b1_host_sessions(id), lease TEXT NOT NULL UNIQUE,
      native TEXT NOT NULL, reply_to TEXT, visible TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS b1_history_order ON b1_history_turns(session,seq);
    CREATE TABLE IF NOT EXISTS b1_workbook_history (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop TEXT NOT NULL REFERENCES shops(id),
      period TEXT NOT NULL, as_of TEXT NOT NULL, updated_at TEXT NOT NULL, request_id TEXT,
      title TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(owner,shop,request_id));
    CREATE INDEX IF NOT EXISTS b1_workbook_owner ON b1_workbook_history(owner,shop,updated_at);
    CREATE TABLE IF NOT EXISTS b1_session_management (
      session TEXT PRIMARY KEY, display_title TEXT, title_state TEXT NOT NULL DEFAULT 'legacy', requested_ms INTEGER,
      pinned_at TEXT, archived_at TEXT, deleted_at TEXT);`);
}

export function transaction<T>(db:DatabaseSync, fn:()=>T) {
  db.exec("BEGIN IMMEDIATE");
  try { const value=fn(); db.exec("COMMIT"); return value; }
  catch(error) { db.exec("ROLLBACK"); throw error; }
}
export function createThread(scope: HostScope, upstream: string): HostThread {
  return withShopDb(db=>{ historySchema(db); return transaction(db,()=>reserveHostThread(db,scope,undefined,upstream)); });
}

export function claimThread(scope: HostScope, id: string): HostThread {
  return withShopDb(db=>{ historySchema(db); return transaction(db,()=>reserveHostThread(db,scope,id)); });
}

export function reserveHostThread(db:DatabaseSync,scope:HostScope,existing?:string,upstream=""):HostThread {
  const now=Date.now(), lease=randomUUID();
  if (!existing) {
    const id=randomUUID(), asOf=scope.asOf || new Date(now).toISOString();
    db.prepare(`INSERT INTO b1_host_sessions(id,owner,shop,datasource,period,as_of,upstream,lease,until_ms)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(id,scope.owner,scope.shop,scope.datasource,scope.period,asOf,upstream,lease,now+16*60000);
    db.prepare("INSERT INTO b1_history_meta(session,updated_at) VALUES(?,?)").run(id,new Date(now).toISOString());
    return {id,upstream,active:"",asOf,lease,pending:null};
  }
  const filter="id=? AND owner=? AND shop=? AND datasource=? AND period=? AND (? IS NULL OR as_of=?)";
  const keys=[existing,scope.owner,scope.shop,scope.datasource,scope.period,scope.asOf??null,scope.asOf??null];
  const row=db.prepare(`UPDATE b1_host_sessions SET lease=?,until_ms=? WHERE ${filter} AND until_ms<=?
    RETURNING upstream,active,as_of,pending`).get(lease,now+16*60000,...keys,now);
  if (!row) {
    if (!db.prepare(`SELECT 1 FROM b1_host_sessions WHERE ${filter}`).get(...keys)) throw new ShopError(404,"找不到当前门店和周期的对话。");
    throw new ShopError(409,"这一对话正在分析，请等待当前回答或停止后重试。");
  }
  return {id:existing,lease,asOf:String(row.as_of),upstream:String(row.upstream),active:String(row.active),
    pending:row.pending ? JSON.parse(String(row.pending)) as PendingClarification : null};
}

export function historyTitle(question:string) {
  return Array.from(question.trim().split(/\r?\n/)[0] || "经营诊断").slice(0,72).join("");
}

export function markActive(thread:HostThread, active:string, exchange:HistoryExchange, replyTo?:string) {
  const first=withShopDb(db => transaction(db,()=>{
    if(thread.workerTicket && !db.prepare("SELECT 1 FROM b1_chat_runs WHERE ticket=? AND lease=?").get(thread.workerTicket,thread.lease)) throw new ShopError(409,"诊断已由其他工作进程接管。");
    const fresh=db.prepare("SELECT 1 FROM b1_history_meta WHERE session=? AND status='empty'").get(thread.id);
    const update=db.prepare("UPDATE b1_host_sessions SET active=?,pending=NULL WHERE id=? AND lease=?")
      .run(active,thread.id,thread.lease);
    if (!update.changes) throw new ShopError(409,"当前请求已经结束，请重新打开会话。");
    db.prepare(`INSERT INTO b1_history_meta(session,title,updated_at,status,legacy) VALUES(?,?,?,'running',1)
      ON CONFLICT(session) DO UPDATE SET title=CASE WHEN title='' THEN excluded.title ELSE title END,
      updated_at=excluded.updated_at,status='running'`).run(thread.id,historyTitle(exchange.question),new Date().toISOString());
    db.prepare(`INSERT INTO b1_history_turns(session,lease,native,reply_to,visible) VALUES(?,?,?,?,?) ON CONFLICT(lease) DO UPDATE SET native=excluded.native,reply_to=excluded.reply_to,visible=excluded.visible`)
      .run(thread.id,thread.lease,active,replyTo||null,JSON.stringify(exchange));
    return Boolean(fresh) && reserveTitle(db,thread.id);
  }));
  if (first) startNaming(thread.id,"diagnosis",exchange.question);
  thread.active = active;
  thread.pending = null;
}

/** 只清理当前提交创建、尚未登记任何轮次的空会话。 */
export function discardNewThread(thread:HostThread,owner:string,shop:string) {
  withShopDb(db=>transaction(db,()=>{
    const empty=db.prepare(`SELECT 1 FROM b1_host_sessions s JOIN b1_history_meta m ON m.session=s.id
      WHERE s.id=? AND s.owner=? AND s.shop=? AND s.lease=? AND m.status='empty'
      AND NOT EXISTS (SELECT 1 FROM b1_history_turns t WHERE t.session=s.id)`).get(thread.id,owner,shop,thread.lease);
    if (!empty) return;
    db.prepare("DELETE FROM b1_history_meta WHERE session=?").run(thread.id);
    db.prepare("DELETE FROM b1_host_sessions WHERE id=? AND lease=?").run(thread.id,thread.lease);
  }));
}

/** 检查后台任务仍由签发时的进程持有且未停止。直接对话没有任务票据，仅使用会话租约。 */
export function holdsWorkerLease(db: DatabaseSync, session: string, lease: string, ticket?: string): boolean {
  if (ticket === undefined) return true;
  return Boolean(db.prepare(`SELECT 1 FROM b1_chat_runs WHERE session=? AND lease=? AND ticket=?
    AND status='running' AND until_ms>?`).get(session, lease, ticket, Date.now()));
}

/** 同一事务内释放本轮租约、关闭经营授权并记录结果。只有有效追问可以在原生任务续答时重新授权。 */
export function releaseThread(
  thread: HostThread, pending: PendingClarification | null = null, exchange?: HistoryExchange, status?: HistoryStatus,
): void {
  withShopDb(
    /** 将任务归属检查和会话收尾放在同一连接中，避免撤销新进程的权限。 */
    (db: DatabaseSync): void => transaction(db,
      /** 仅当前租约可以结束会话；已失租的工具凭证不能随追问恢复。 */
      (): void => {
        const { id, lease, workerTicket } = thread;
        if (workerTicket && !db.prepare("SELECT 1 FROM b1_chat_runs WHERE ticket=? AND lease=?").get(workerTicket, lease)) return;
        const session = db.prepare("SELECT until_ms FROM b1_host_sessions WHERE id=? AND lease=?").get(id, lease);
        if (!session) return;
        if (pending && Number(session.until_ms) > Date.now() && holdsWorkerLease(db, id, lease, workerTicket)) {
          db.prepare(`UPDATE b1_store_access SET waiting_native=?,waiting_id=?
            WHERE session=? AND lease=? AND worker_ticket IS ?`).run(thread.active, pending.id, id, lease, workerTicket ?? null);
        } else {
          db.prepare("DELETE FROM b1_store_access WHERE session=?").run(id);
        }
        db.prepare("UPDATE b1_host_sessions SET lease='',until_ms=0,active=?,pending=? WHERE id=? AND lease=?")
          .run(pending ? thread.active : "", pending ? JSON.stringify(pending) : null, id, lease);
        if (exchange) db.prepare("UPDATE b1_history_turns SET visible=? WHERE session=? AND lease=?")
          .run(JSON.stringify(exchange), id, lease);
        if (status) db.prepare("UPDATE b1_history_meta SET status=?,updated_at=? WHERE session=?")
          .run(status, new Date().toISOString(), id);
      },
    ),
  );
}
