/**
 * B1 按会话清理私有资料。业务删除与退役命令共用同一事务内的处理规则。
 * 保留门店资料、共享报告的私有来源及仍被任何资料引用的内容，不认领未绑定的草稿。
 */
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";

/**
 * 会话中的成果需成功完成。删除会话时仅将已显式保存且当时可读的成果解绑。
 * 计算时已登记全部直接和间接依赖，解绑不授予原件访问权。再分析共享成果时，
 * 其私有来源必须确切地属于同店共享的上游版本，不能借用其他会话的文件。
 */
export const validExport = `(i.origin NOT LIKE 'b1-analysis/%' OR (
  ((i.kind='result' AND i.scope='shop' AND i.sessionId IS NULL) OR EXISTS(
    SELECT 1 FROM b1_runs r WHERE r.owner=i.owner AND r.scope=i.shop
      AND r.session=i.sessionId AND r.turn_id=i.turnId AND r.status='done'))
  AND NOT EXISTS(SELECT 1 FROM b1_analysis_sources e LEFT JOIN b1_workspace_items s
    ON s.id=e.source AND s.owner=i.owner AND s.shop=i.shop AND s.version=e.version
      AND (s.scope='shop' OR (s.scope='session' AND s.draftId IS NULL AND (
        s.sessionId IS i.sessionId OR EXISTS(
          SELECT 1 FROM b1_analysis_sources v JOIN b1_workspace_items p
            ON p.id=v.source AND p.version=v.version AND p.owner=i.owner AND p.shop=i.shop
              AND p.scope='shop' AND p.kind='result' AND p.sessionId IS s.sessionId
            JOIN b1_analysis_sources a ON a.item=p.id AND a.source=s.id AND a.version=s.version
          WHERE v.item=i.id))))
    WHERE e.item=i.id AND (s.id IS NULL OR NOT EXISTS(
      SELECT 1 FROM b1_workspace_blobs b WHERE b.digest=s.digest AND length(b.bytes)=s.size)
      OR EXISTS(SELECT 1 FROM b1_workspace_items n
        WHERE n.owner=i.owner AND n.shop=i.shop AND n.sourceNoteId=s.sourceNoteId AND n.version>s.version
          AND (n.scope='shop' OR n.sessionId=i.sessionId OR n.sessionId=s.sessionId))))))`;

/** 在清理资料的写事务中回收已删除版本的内容，不影响其他门店、共享原件或草稿复用的相同字节。 */
export function discardUnreferencedBlobs(db: DatabaseSync, removed: readonly Record<string, SQLOutputValue>[]): void {
  const discard = db.prepare(`DELETE FROM b1_workspace_blobs WHERE digest=?
    AND NOT EXISTS(SELECT 1 FROM b1_workspace_items WHERE digest=?)`);
  for (const { digest } of removed) discard.run(digest, digest);
}

/** 回收本轮未交付的分析文件。报告有独立的交付回执，同轮已登记的报告仍可下载。 */
export function discardPendingExports(db: DatabaseSync, owner: string, shop: string, sessionId: string, turnId: string): void {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?");
  if (!exists.get("b1_workspace_items")) return;
  const removed = db.prepare(`DELETE FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND turnId=?
    AND scope='session' AND kind='result' AND origin LIKE 'b1-analysis/%' RETURNING digest`).all(owner, shop, sessionId, turnId);
  if (removed.length && exists.get("b1_workspace_blobs")) discardUnreferencedBlobs(db, removed);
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
    if (exists.get("b1_analysis_sources") && exists.get("b1_runs") && exists.get("b1_workspace_blobs")) {
      // 先固定合格成果的集合，再解绑。否则一条更新可能改变另一条成果的间接来源判定。
      db.prepare(`WITH saved AS MATERIALIZED (
          SELECT i.id FROM b1_workspace_items i
          WHERE i.owner=? AND i.shop=? AND i.sessionId=? AND i.scope='shop' AND i.kind='result'
            AND i.origin LIKE 'b1-analysis/%' AND ${validExport})
        UPDATE b1_workspace_items SET sessionId=NULL,draftId=NULL
          WHERE id IN (SELECT id FROM saved)`).run(...keys);
      // 不将来源升级到门店范围，也不写入允许浏览器经由报告回看的旧版来源关系。
      db.prepare(`UPDATE b1_workspace_items AS s SET sessionId=NULL,draftId=NULL
        WHERE s.owner=? AND s.shop=? AND s.sessionId=? AND s.scope='session' AND EXISTS(
          SELECT 1 FROM b1_analysis_sources e JOIN b1_workspace_items p ON p.id=e.item
          WHERE e.source=s.id AND e.version=s.version AND p.owner=s.owner AND p.shop=s.shop
            AND p.scope='shop' AND p.kind='result' AND p.origin LIKE 'b1-analysis/%' AND p.sessionId IS NULL)`).run(...keys);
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
