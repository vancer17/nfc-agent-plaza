/** B1 业务会话与独立工作簿共用的历史管理、标题和同步写事务。 */
import type { DatabaseSync } from "node:sqlite";

/** 领取等待、模型生成和回传共用的有效期。过期后展示本地标题或推荐，不再等待。 */
export const copyWindowMs = 45_000;

/** 保留单表历史、展示管理及随会话删除的补录去重键。业务会话及运行由聊天仓储建立。 */
export function historySchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_workbook_history (
      id TEXT PRIMARY KEY, owner TEXT NOT NULL, shop TEXT NOT NULL REFERENCES shops(id),
      period TEXT NOT NULL, as_of TEXT NOT NULL, updated_at TEXT NOT NULL, request_id TEXT,
      title TEXT NOT NULL, payload TEXT NOT NULL, UNIQUE(owner,shop,request_id));
    CREATE INDEX IF NOT EXISTS b1_workbook_owner ON b1_workbook_history(owner,shop,updated_at);
    -- 保存至门店的补录独立于会话生命周期，删除聊天后仅保留拒绝旧提交所需的标识。
    CREATE TABLE IF NOT EXISTS b1_deleted_supplements (
      owner TEXT NOT NULL, shop TEXT NOT NULL, request_id TEXT NOT NULL, PRIMARY KEY(owner,shop,request_id));
    CREATE TABLE IF NOT EXISTS b1_session_management (
      session TEXT PRIMARY KEY, display_title TEXT, title_state TEXT NOT NULL DEFAULT 'legacy', requested_ms INTEGER,
      pinned_at TEXT, archived_at TEXT, deleted_at TEXT);
    CREATE INDEX IF NOT EXISTS b1_title_requests ON b1_session_management(requested_ms)
      WHERE title_state='copy_pending';
    -- 同一经营者、门店范围和周期只保留一批建议。上下文只包含统计类别与时段。
    CREATE TABLE IF NOT EXISTS b1_starter_sets (
      owner TEXT NOT NULL, scope TEXT NOT NULL, period TEXT NOT NULL, id TEXT UNIQUE NOT NULL,
      processor TEXT NOT NULL, input TEXT NOT NULL, requested_ms INTEGER NOT NULL, claimed_ms INTEGER,
      questions TEXT, PRIMARY KEY(owner,scope,period));
    CREATE INDEX IF NOT EXISTS b1_starter_requests ON b1_starter_sets(requested_ms);`);
}

/** 同步执行一次门店库写入，成功提交结果，发生异常时回滚全部变更。 */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const value=fn(); db.exec("COMMIT"); return value; }
  catch(error) { db.exec("ROLLBACK"); throw error; }
}

/** 仅首次问答成功后登记一次，不对存量会话回填。提前手改名或已删除时不能排队。 */
export function requestTitle(db: DatabaseSync, session: string, runId: string, now: number): void {
  db.prepare(`INSERT INTO b1_session_management(session,title_state,requested_ms)
    SELECT ?, 'copy_pending', ? WHERE ?=(SELECT id FROM b1_runs WHERE session=? AND status NOT IN ('stopped','failed') ORDER BY seq LIMIT 1)
    ON CONFLICT(session) DO UPDATE SET title_state=excluded.title_state,requested_ms=excluded.requested_ms
    WHERE title_state='legacy' AND display_title IS NULL AND deleted_at IS NULL`).run(session,now,runId,session);
}
