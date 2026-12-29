/** B1 业务会话与独立工作簿共用的历史管理、标题和同步写事务。 */
import type { DatabaseSync } from "node:sqlite";

/** 只创建仍在使用的单表历史和展示管理数据，业务会话及运行由聊天仓储建立。 */
export function historySchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_workbook_history (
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

/** 取首问第一行作为默认标题，限制为 72 个字符并保留完整码点。 */
export function historyTitle(question: string): string {
  return Array.from(question.trim().split(/\r?\n/)[0] || "经营诊断").slice(0,72).join("");
}
