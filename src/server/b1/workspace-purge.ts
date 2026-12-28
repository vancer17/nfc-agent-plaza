/**
 * B1 按会话清理私有资料。业务删除与退役命令共用同一事务内的处理规则。
 * 保留门店资料、共享报告的私有来源及仍被任何资料引用的内容，不认领未绑定的草稿。
 */
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

/** 在清理资料的写事务中回收已删除版本的内容，不影响其他门店、共享原件或草稿复用的相同字节。 */
export function discardUnreferencedBlobs(db: DatabaseSync, removed: readonly Record<string, SQLOutputValue>[]): void {
  const discard = db.prepare(`DELETE FROM b1_workspace_blobs WHERE digest=?
    AND NOT EXISTS(SELECT 1 FROM b1_workspace_items WHERE digest=?)`);
  for (const { digest } of removed) discard.run(digest, digest);
}

/** 在调用方已核实的经营者、门店、会话范围内删除私有版本和授权关系，允许旧库缺少后建的表。 */
export function purgeWorkspaceSession(db: DatabaseSync, owner: string, shop: string, sessionId: string): void {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const keys = [owner, shop, sessionId];
  if (exists.get("b1_workspace_items")) {
    const affected = db.prepare(`SELECT DISTINCT digest FROM b1_workspace_items
      WHERE owner=? AND shop=? AND sessionId=? AND scope='session'`).all(...keys);
    if (exists.get("b1_workspace_uploads")) {
      // 仅移除目标已固定到本次会话的私有上传。尚无会话的独立草稿继续保留。
      const removed = db.prepare(`DELETE FROM b1_workspace_items WHERE owner=? AND shop=? AND scope='session'
        AND sessionId IS NULL AND draftId IS NOT NULL AND kind='upload'
        AND id IN (SELECT item FROM b1_workspace_uploads WHERE target_session=?) RETURNING digest`).all(...keys);
      for (const row of removed) affected.push(row);
    }
    // 依赖只从同店已保存的成果出发。解绑私有行以使旧会话编号和草稿编号都无法直接读取。
    if (exists.get("b1_workspace_sources")) {
      db.prepare(`UPDATE b1_workspace_items SET sessionId=NULL,draftId=NULL
        WHERE owner=? AND shop=? AND sessionId=? AND scope='session' AND id IN (
          SELECT e.source FROM b1_workspace_sources e JOIN b1_workspace_items p ON p.id=e.item
          WHERE p.owner=? AND p.shop=? AND p.scope='shop' AND p.kind='result')`).run(...keys, owner, shop);
    }
    db.prepare("DELETE FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND scope='session'").run(...keys);
    if (exists.get("b1_workspace_blobs")) discardUnreferencedBlobs(db, affected);
  }
  // 读记录、召回和归档缺口仅存在于尚未退役的旧库，旧版本退役后即可移除这些分支。
  for (const table of ["b1_workspace_inputs", "b1_workspace_turn_refs", "b1_workspace_reads", "b1_workspace_recalls"]) {
    if (exists.get(table)) db.prepare("DELETE FROM " + table + " WHERE sessionId=?").run(sessionId);
  }
  for (const table of ["b1_workspace_drafts", "b1_workspace_capture_gaps", "b1_workspace_captures"]) {
    if (exists.get(table)) db.prepare("DELETE FROM " + table + " WHERE owner=? AND shop=? AND sessionId=?").run(...keys);
  }
}
