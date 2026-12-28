/**
 * B1 按会话清理私有资料。业务删除与退役命令共用同一事务内的处理规则。
 * 保留门店资料、共享报告的私有来源及仍被任何资料引用的内容，不认领未绑定的草稿。
 */
import type { DatabaseSync } from "node:sqlite";

/** 在调用方已核实的经营者、门店、会话范围内删除私有版本和授权关系，允许旧库缺少后建的表。 */
export function purgeWorkspaceSession(db: DatabaseSync, owner: string, shop: string, sessionId: string): void {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  const keys = [owner, shop, sessionId];
  if (exists.get("b1_workspace_items")) {
    const affected = db.prepare(`SELECT DISTINCT digest FROM b1_workspace_items
      WHERE owner=? AND shop=? AND sessionId=? AND scope='session'`).all(...keys);
    // 依赖只从同店已保存的成果出发。解绑私有行以使旧会话编号和草稿编号都无法直接读取。
    if (exists.get("b1_workspace_sources")) {
      db.prepare(`UPDATE b1_workspace_items SET sessionId=NULL,draftId=NULL
        WHERE owner=? AND shop=? AND sessionId=? AND scope='session' AND id IN (
          SELECT e.source FROM b1_workspace_sources e JOIN b1_workspace_items p ON p.id=e.item
          WHERE p.owner=? AND p.shop=? AND p.scope='shop' AND p.kind='result')`).run(...keys, owner, shop);
    }
    db.prepare("DELETE FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND scope='session'").run(...keys);
    if (exists.get("b1_workspace_blobs")) {
      const discard = db.prepare("DELETE FROM b1_workspace_blobs WHERE digest=? AND NOT EXISTS(SELECT 1 FROM b1_workspace_items WHERE digest=?)");
      for (const { digest } of affected) discard.run(digest, digest);
    }
  }
  // 读记录、召回和归档缺口仅存在于尚未退役的旧库，旧版本退役后即可移除这些分支。
  for (const table of ["b1_workspace_inputs", "b1_workspace_turn_refs", "b1_workspace_reads", "b1_workspace_recalls"]) {
    if (exists.get(table)) db.prepare("DELETE FROM " + table + " WHERE sessionId=?").run(sessionId);
  }
  for (const table of ["b1_workspace_drafts", "b1_workspace_capture_gaps", "b1_workspace_captures"]) {
    if (exists.get(table)) db.prepare("DELETE FROM " + table + " WHERE owner=? AND shop=? AND sessionId=?").run(...keys);
  }
}
