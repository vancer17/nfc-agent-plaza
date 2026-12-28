/** B1 历史管理与旧资料授权。原生会话表保留至既有资料和工具完成迁移，不作为业务问答的历史来源。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { B1Period } from "@/domain/b1/evidence";
import type { HistoryExchange, HistoryStatus } from "@/domain/b1/history";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";

/** 旧资料绑定使用的经营者、门店、原生数据源与统计周期。 */
export interface HostScope { owner: string; shop: string; datasource: string; period: B1Period; asOf?: string }
/** 旧工具只凭租约、活动任务和追问编号限定授权，无需读取原生的提问或事件。 */
export interface HostThread {
  workerTicket?: string;
  id: string;
  upstream: string;
  active: string;
  asOf: string;
  lease: string;
  pending: { id: string } | null;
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

/** 同步执行一次门店库写入，成功提交结果，发生异常时回滚全部变更。 */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const value=fn(); db.exec("COMMIT"); return value; }
  catch(error) { db.exec("ROLLBACK"); throw error; }
}
/** 按门店和数据源创建旧资料所属的会话，并签发独立的工具租约。 */
export function createThread(scope: HostScope, upstream: string): HostThread {
  return withShopDb(
    /** 同一连接内准备旧资料表并写入会话。 */
    (db: DatabaseSync): HostThread => {
      historySchema(db);
      return transaction(db,
        /** 新建绑定，不继承其他会话的权限。 */
        (): HostThread => reserveHostThread(db, scope, undefined, upstream),
      );
    },
  );
}

/** 重新申请已存在的资料会话租约，不能覆盖其他仍在使用的租约。 */
export function claimThread(scope: HostScope, id: string): HostThread {
  return withShopDb(
    /** 旧会话须先存在，再按原经营范围重取租约。 */
    (db: DatabaseSync): HostThread => transaction(db,
      /** 在写锁内校验范围和原租约。 */
      (): HostThread => reserveHostThread(db, scope, id),
    ),
  );
}

/** 在调用方事务内创建或领取旧资料会话，只取续授权所需的原生追问编号。 */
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
    RETURNING upstream,active,as_of,json_extract(pending,'$.id') AS pending_id`).get(lease,now+16*60000,...keys,now);
  if (!row) {
    if (!db.prepare(`SELECT 1 FROM b1_host_sessions WHERE ${filter}`).get(...keys)) throw new ShopError(404,"找不到当前门店和周期的对话。");
    throw new ShopError(409,"这一对话正在分析，请等待当前回答或停止后重试。");
  }
  return {id:existing,lease,asOf:String(row.as_of),upstream:String(row.upstream),active:String(row.active),
    pending: typeof row.pending_id === "string" ? { id: row.pending_id } : null };
}

/** 取首问第一行作为默认标题，限制为 72 个字符并保留完整码点。 */
export function historyTitle(question: string): string {
  return Array.from(question.trim().split(/\r?\n/)[0] || "经营诊断").slice(0,72).join("");
}

/** 将原生轮次登记为旧经营笔记的可核对来源，不再为实验会话生成标题或发布目录项。 */
export function markActive(thread: HostThread, active: string, exchange: HistoryExchange): void {
  withShopDb(
    /** 只在持有旧会话当前租约时保存来源。 */
    (db: DatabaseSync): void => transaction(db,
      /** 原生任务与可引用的轮次原话须同时落库。 */
      (): void => {
        const { id, lease, workerTicket } = thread;
        const update = db.prepare("UPDATE b1_host_sessions SET active=?,pending=NULL WHERE id=? AND lease=? AND until_ms>?")
          .run(active, id, lease, Date.now());
        if (!update.changes || !holdsWorkerLease(db, id, lease, workerTicket)) throw new ShopError(409, "当前请求已经结束，请重新打开会话。");
        db.prepare("UPDATE b1_history_meta SET status='running' WHERE session=?").run(id);
        db.prepare("INSERT INTO b1_history_turns(session,lease,native,visible) VALUES(?,?,?,?)")
          .run(id, lease, active, JSON.stringify(exchange));
      },
    ),
  );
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
  thread: HostThread, pending: HostThread["pending"] = null, exchange?: HistoryExchange, status?: HistoryStatus,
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
