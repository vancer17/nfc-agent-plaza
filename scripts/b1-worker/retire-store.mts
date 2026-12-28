/** B1 旧实验会话的离线仓储。只接受明确选中的旧会话，复用现行资料的发布和删除事务。 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { transaction } from "../../src/server/b1/history-store.ts";
import { purgeWorkspaceSession } from "../../src/server/b1/workspace-purge.ts";
import { insertWorkspaceNote, workspaceStorageSchema } from "../../src/server/b1/workspace-storage.ts";

/** 只读取判定范围、活动性和远端归属需要的旧字段，绝不读取聊天正文或凭证。 */
const sessionSchema = z.object({
  id: z.uuid(), owner: z.string(), shop: z.string(), datasource: z.string(), upstream: z.string(),
  active: z.string(), until_ms: z.int(), lease: z.string(),
});
/** 会话绑定只在本次离线操作中使用，不可直接输出。 */
export type LegacySession = z.infer<typeof sessionSchema>;

/** 旧数据库只可能建有部分业务表，盘点和删除都不为此补建旧表。 */
function exists(db: DatabaseSync, table: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(table));
}

/** 盘点前后确认外键和 SQLite 页面完整，执行失败必须保留原数据库。 */
export function verify(db: DatabaseSync): void {
  if (!exists(db, "shops") || db.prepare("PRAGMA integrity_check(1)").get()?.integrity_check !== "ok"
    || db.prepare("PRAGMA foreign_key_check").get()) throw new Error("database-check");
}

/** 只统计不能因旧会话退役而减少的资产，私有文件依赖使用共享成果到原件的真实关联计数。 */
export function protectedAssets(db: DatabaseSync): Record<string, number> {
  const result: Record<string, number> = {};
  for (const name of ["shops", "b1_inputs", "b1_chat_measures", "b1_workbook_history", "b1_operating_notes",
    "b1_note_reme_refs", "b1_sessions", "b1_runs", "b1_note_captures", "b1_note_proposals", "b1_run_reports"]) {
    result[name] = exists(db, name) ? Number(db.prepare("SELECT count(*) n FROM " + name).get()?.n) : 0;
  }
  if (exists(db, "b1_workspace_items")) {
    result.shared = Number(db.prepare("SELECT count(*) n FROM b1_workspace_items WHERE scope='shop' AND kind!='note'").get()?.n);
    result.drafts = Number(db.prepare("SELECT count(*) n FROM b1_workspace_items WHERE sessionId IS NULL AND draftId IS NOT NULL").get()?.n);
    result.sources = exists(db, "b1_workspace_sources") ? Number(db.prepare(`SELECT count(*) n FROM b1_workspace_sources e
      JOIN b1_workspace_items w ON w.id=e.item WHERE w.scope='shop' AND w.kind='result'`).get()?.n) : 0;
  } else result.shared = result.drafts = result.sources = 0;
  return result;
}

/** 只核对本次退役涉及的门店共享成果。旧缺口按轮次登记，其他私有轮次缺件不妨碍清理。 */
function missingArchive(db: DatabaseSync, session: LegacySession): boolean {
  if (!exists(db, "b1_workspace_items")) return false;
  const { owner, shop, id } = session;
  if (!exists(db, "b1_workspace_sources")) {
    return Boolean(db.prepare(`SELECT 1 FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=?
      AND scope='shop' AND kind='result'`).get(owner, shop, id));
  }
  const shared = db.prepare(`SELECT p.id,p.sessionId,p.turnId FROM b1_workspace_items p
    WHERE p.owner=? AND p.shop=? AND p.scope='shop' AND p.kind='result' AND (p.sessionId=? OR EXISTS (
      SELECT 1 FROM b1_workspace_sources e JOIN b1_workspace_items s ON s.id=e.source
      WHERE e.item=p.id AND s.sessionId=?))`).all(owner, shop, id, id);
  if (!shared.length) return false;
  if (!exists(db, "b1_workspace_blobs")) return true;
  const gap = exists(db, "b1_workspace_capture_gaps") && db.prepare(`SELECT 1 FROM b1_workspace_capture_gaps
    WHERE owner=? AND shop=? AND sessionId=? AND turnId=?`);
  const unlinked = exists(db, "b1_workspace_turn_refs") && db.prepare(`SELECT 1 FROM b1_workspace_turn_refs t
    WHERE t.sessionId=? AND t.turnId=? AND t.item<>? AND NOT EXISTS (
      SELECT 1 FROM b1_workspace_sources e WHERE e.item=? AND e.source=t.item)`);
  const files = db.prepare(`SELECT i.digest,i.size,b.bytes FROM (SELECT ? AS id UNION SELECT source FROM b1_workspace_sources WHERE item=?) f
    LEFT JOIN b1_workspace_items i ON i.id=f.id AND i.owner=? AND i.shop=?
    LEFT JOIN b1_workspace_blobs b ON b.digest=i.digest`);
  for (const report of shared) {
    if (gap && gap.get(owner, shop, report.sessionId, report.turnId)) return true;
    if (unlinked && unlinked.get(report.sessionId, report.turnId, report.id, report.id)) return true;
    for (const file of files.iterate(report.id, report.id, owner, shop)) {
      if (!(file.bytes instanceof Uint8Array) || !file.bytes.length || file.bytes.length !== file.size
        || createHash("sha256").update(file.bytes).digest("hex") !== file.digest) return true;
    }
  }
  return false;
}

/** 区分已退役的合成经营者和单店真实账号，拒绝会话编号冲突、并发使用或其他经营者的记录。 */
export function blocked(db: DatabaseSync, session: LegacySession): string | null {
  const { id, owner, shop, upstream } = session;
  const merchant = owner.startsWith("b1:all:") ? Buffer.from(owner.split(":")[3] ?? "", "base64url").toString() : owner;
  if (!merchant || !db.prepare("SELECT 1 FROM shops WHERE owner=? AND id=?").get(merchant, shop)) return "ownership-changed";
  for (const table of ["b1_sessions", "b1_workbook_history"]) {
    if (exists(db, table) && db.prepare("SELECT 1 FROM " + table + " WHERE id=?").get(id)) return "id-collision";
  }
  if (upstream && db.prepare("SELECT 1 FROM b1_host_sessions WHERE upstream=? AND id!=?").get(upstream, id)) {
    return "shared-upstream";
  }
  if (session.until_ms > Date.now() || (exists(db, "b1_chat_runs") && db.prepare(
    "SELECT 1 FROM b1_chat_runs WHERE session=? AND status IN ('accepted','running','stopping')").get(id))) {
    return "run-not-drained";
  }
  if (exists(db, "b1_note_jobs") && db.prepare("SELECT 1 FROM b1_note_jobs WHERE session=? AND status='running'").get(id)) {
    return "notes-not-drained";
  }
  if (missingArchive(db, session)) return "missing-archive";
  return null;
}

/** 仅枚举确实存在的旧会话。传入业务会话或不存在的编号不能选中其他同店会话。 */
export function sessions(db: DatabaseSync): Map<string, LegacySession> {
  const entries = new Map<string, LegacySession>();
  if (exists(db, "b1_host_sessions")) {
    for (const row of db.prepare(`SELECT id,owner,shop,datasource,upstream,active,until_ms,lease
      FROM b1_host_sessions ORDER BY id`).iterate()) {
      const session = sessionSchema.parse(row);
      entries.set(session.id, session);
    }
  }
  return entries;
}

/** 每次写入都核对备份时的真实绑定与活动状态，不能将旧授权清理应用到新任务或新远端会话。 */
function recheck(db: DatabaseSync, session: LegacySession): void {
  const current = db.prepare(`SELECT id,owner,shop,datasource,upstream,active,until_ms,lease FROM b1_host_sessions WHERE id=?`).get(session.id);
  if (!current || JSON.stringify(sessionSchema.parse(current)) !== JSON.stringify(session) || blocked(db, session)) {
    throw new Error("binding-changed");
  }
}

/** 撤销本地旧工具的两种凭证；即使远端不可达也不恢复它们。 */
export function revoke(db: DatabaseSync, session: LegacySession): void {
  transaction(db,
    /** 同步撤销同一轮经营和地图资料授权。 */
    (): void => {
      recheck(db, session);
      for (const table of ["b1_map_access", "b1_store_access"]) {
        if (exists(db, table)) db.prepare("DELETE FROM " + table + " WHERE session=?").run(session.id);
      }
    },
  );
}

/** 首次验证快照后、发送远端删除前记住绑定摘要。丢失删除回执时，仅同一服务和会话的重试可接受 404。 */
export function deletionIntent(db: DatabaseSync, session: LegacySession, origin: string, verified: boolean): boolean {
  const fingerprint = createHash("sha256").update(JSON.stringify([origin, session])).digest("hex");
  if (!verified) {
    return exists(db, "b1_retirement_pending") && Boolean(db.prepare(
      "SELECT 1 FROM b1_retirement_pending WHERE session=? AND fingerprint=?").get(session.id, fingerprint));
  }
  return transaction(db,
    /** 新的删除请求必须仍然指向备份中的同一绑定，成功清理会话后外键同步移除摘要。 */
    (): boolean => {
      recheck(db, session);
      db.exec(`CREATE TABLE IF NOT EXISTS b1_retirement_pending(
        session TEXT PRIMARY KEY REFERENCES b1_host_sessions(id) ON DELETE CASCADE, fingerprint TEXT NOT NULL)`);
      db.prepare(`INSERT INTO b1_retirement_pending(session,fingerprint) VALUES(?,?)
        ON CONFLICT(session) DO UPDATE SET fingerprint=excluded.fingerprint`).run(session.id, fingerprint);
      return true;
    },
  );
}

/** 补发已入笔记账本但未登记工作区的确切版本，不触发提炼，不把其他会话或候选作为来源。 */
function publishMissing(db: DatabaseSync, session: LegacySession): void {
  if (!exists(db, "b1_operating_notes")) return;
  const { owner, shop, id } = session;
  const notes = db.prepare(`SELECT id,version,title,body FROM b1_operating_notes n
    WHERE owner=? AND shop=? AND workspace_id='' AND EXISTS (
      SELECT 1 FROM json_each(n.sources) s WHERE json_extract(s.value,'$.sessionId')=?)`).all(owner, shop, id);
  if (!notes.length) return;
  workspaceStorageSchema(db);
  for (const row of notes) {
    const file = insertWorkspaceNote(db, owner, shop, { noteId: String(row.id), revision: Number(row.version),
      title: String(row.title), markdown: String(row.body) });
    const valid = db.prepare(`SELECT 1 FROM b1_workspace_items w JOIN b1_workspace_blobs b ON b.digest=w.digest
      WHERE w.id=? AND w.owner=? AND w.shop=? AND w.scope='shop' AND w.kind='note'
      AND w.sourceNoteId=? AND w.version=? AND b.bytes=?`).get(file, owner, shop, row.id, row.version, Buffer.from(String(row.body)));
    if (!valid) throw new Error("note-conflict");
    db.prepare("UPDATE b1_operating_notes SET workspace_id=? WHERE owner=? AND shop=? AND id=? AND version=?")
      .run(file, owner, shop, row.id, row.version);
  }
}

/** 单会话清理事务保留共享资料和授权原话，清理旧任务及其事件、照片、评价和历史。 */
export function retire(db: DatabaseSync, session: LegacySession): void {
  transaction(db,
    /** 外键或保护资产数量不符合预期时整笔回滚，便于按原 ID 重试。 */
    (): void => {
      recheck(db, session);
      const before = protectedAssets(db);
      const { owner, shop, id } = session;
      publishMissing(db, session);
      purgeWorkspaceSession(db, owner, shop, id);
      if (exists(db, "b1_chat_run_events") && exists(db, "b1_chat_runs")) {
        db.prepare("DELETE FROM b1_chat_run_events WHERE run IN (SELECT id FROM b1_chat_runs WHERE session=?)").run(id);
      }
      if (exists(db, "b1_review_rows") && exists(db, "b1_review_files")) {
        db.prepare("DELETE FROM b1_review_rows WHERE dataset IN (SELECT id FROM b1_review_files WHERE session=?)").run(id);
      }
      for (const table of ["b1_chat_runs", "b1_review_files", "b1_field_photos", "b1_history_turns",
        "b1_history_meta", "b1_session_management", "b1_note_consent", "b1_note_jobs"]) {
        if (exists(db, table)) db.prepare("DELETE FROM " + table + " WHERE session=?").run(id);
      }
      const removed = db.prepare("DELETE FROM b1_host_sessions WHERE id=? AND owner=? AND shop=?").run(id, owner, shop);
      if (!removed.changes || db.prepare("PRAGMA foreign_key_check").get()
        || !isDeepStrictEqual(before, protectedAssets(db))) throw new Error("protected-assets");
    },
  );
}
