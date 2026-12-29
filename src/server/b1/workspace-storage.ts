/**
 * B1 资料存储。业务仓储与离线退役命令共享版本、内容和来源的写入约束。
 * 调用方先验证商户归属并持有事务。本模块不打开数据库，也不创建任何聊天会话。
 */
import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WorkspaceKind, WorkspaceScope } from "../../domain/b1/workspace.ts";
import { RequestError as ShopError } from "../request.ts";

/** 建立不可变资料、内容去重表及业务轮次所使用的授权关系。 */
export function workspaceStorageSchema(db: DatabaseSync): void {
  db.exec(`CREATE TABLE IF NOT EXISTS b1_workspace_blobs(digest TEXT PRIMARY KEY,bytes BLOB NOT NULL);
    CREATE TABLE IF NOT EXISTS b1_workspace_items(
      id TEXT PRIMARY KEY,owner TEXT NOT NULL,shop TEXT NOT NULL REFERENCES shops(id),origin TEXT NOT NULL,
      kind TEXT NOT NULL,scope TEXT NOT NULL,title TEXT NOT NULL,mime TEXT NOT NULL,size INTEGER NOT NULL,
      digest TEXT NOT NULL REFERENCES b1_workspace_blobs(digest),version INTEGER NOT NULL,updatedAt TEXT NOT NULL,
      sessionId TEXT,draftId TEXT,turnId TEXT,sourcePath TEXT,sourceNoteId TEXT,UNIQUE(owner,shop,origin));
    CREATE INDEX IF NOT EXISTS b1_workspace_browse ON b1_workspace_items(owner,shop,scope,sessionId,draftId,updatedAt);
    CREATE INDEX IF NOT EXISTS b1_workspace_digest ON b1_workspace_items(digest);
    CREATE INDEX IF NOT EXISTS b1_workspace_turn ON b1_workspace_items(owner,shop,sessionId,turnId);
    CREATE TABLE IF NOT EXISTS b1_workspace_sources(
      item TEXT NOT NULL REFERENCES b1_workspace_items(id) ON DELETE CASCADE,
      source TEXT NOT NULL REFERENCES b1_workspace_items(id) ON DELETE CASCADE,PRIMARY KEY(item,source));
    CREATE TABLE IF NOT EXISTS b1_workspace_inputs(
      sessionId TEXT NOT NULL,turnId TEXT NOT NULL,item TEXT NOT NULL REFERENCES b1_workspace_items(id) ON DELETE CASCADE,
      PRIMARY KEY(sessionId,turnId,item));
    CREATE TABLE IF NOT EXISTS b1_workspace_turn_refs(
      sessionId TEXT NOT NULL,turnId TEXT NOT NULL,item TEXT NOT NULL REFERENCES b1_workspace_items(id) ON DELETE CASCADE,
      PRIMARY KEY(sessionId,turnId,item));
    -- 不可变的上传意图供重试与草稿认领核对。认领、共享仅改变资料当前可见范围，不改写原请求。
    CREATE TABLE IF NOT EXISTS b1_workspace_uploads(
      item TEXT PRIMARY KEY REFERENCES b1_workspace_items(id) ON DELETE CASCADE,
      draft TEXT,target_session TEXT,requested_scope TEXT NOT NULL,retain INTEGER NOT NULL CHECK(retain IN (0,1)));
    CREATE INDEX IF NOT EXISTS b1_workspace_upload_draft ON b1_workspace_uploads(draft);
    CREATE INDEX IF NOT EXISTS b1_workspace_upload_target ON b1_workspace_uploads(target_session);
    CREATE TABLE IF NOT EXISTS b1_workspace_drafts(owner TEXT NOT NULL,shop TEXT NOT NULL,
      draftId TEXT NOT NULL,sessionId TEXT NOT NULL,PRIMARY KEY(owner,shop,draftId));`);
}

/** 当前经营会话和未删除的独立单表记录才允许绑定私有资料。 */
export function hasWorkspaceSession(db: DatabaseSync, owner: string, shop: string, id: string): boolean {
  return Boolean(db.prepare(`SELECT 1 FROM b1_sessions WHERE id=? AND owner=? AND scope=?
    UNION ALL SELECT 1 FROM b1_workbook_history w WHERE w.id=? AND w.owner=? AND w.shop=?
    AND NOT EXISTS(SELECT 1 FROM b1_session_management g WHERE g.session=w.id AND g.deleted_at IS NOT NULL)`)
    .get(id, owner, shop, id, owner, shop));
}

/** 工作区版本的写入参数。补件可重用报告登记过的业务编号，普通资料由服务端分配。 */
interface NewItem {
  id?: string;
  origin:string; title:string; kind:WorkspaceKind; scope:WorkspaceScope; mime:string; bytes:Buffer;
  sessionId?:string; draftId?:string; turnId?:string; sourcePath?:string; sourceNoteId?:string; version?:number;
}
/** 同一业务来源只登记一次。只允许用摘要一致的内容修复缺失或长度异常的原件。 */
export function insertWorkspaceItem(db: DatabaseSync, owner: string, shop: string, value: NewItem): string {
  const digest=createHash("sha256").update(value.bytes).digest("hex");
  const existing=db.prepare("SELECT id,digest,title,scope FROM b1_workspace_items WHERE owner=? AND shop=? AND origin=?")
    .get(owner,shop,value.origin);
  if (existing) {
    if (String(existing.digest)!==digest || String(existing.title)!==value.title)
      throw new ShopError(409,"同一份资料版本已保存为不同内容，请重新提交新版本。");
    if (value.id !== undefined) {
      if (existing.id !== value.id) throw new ShopError(409, "原件编号与登记不符。");
      db.prepare(`INSERT INTO b1_workspace_blobs(digest,bytes) VALUES(?,?)
        ON CONFLICT(digest) DO UPDATE SET bytes=excluded.bytes WHERE length(bytes)<>length(excluded.bytes)`)
        .run(digest, value.bytes);
    }
    return String(existing.id);
  }
  const id = value.id ?? randomUUID();
  db.prepare("INSERT OR IGNORE INTO b1_workspace_blobs(digest,bytes) VALUES(?,?)").run(digest,value.bytes);
  db.prepare(`INSERT INTO b1_workspace_items(id,owner,shop,origin,title,kind,scope,mime,size,digest,version,updatedAt,
      sessionId,draftId,turnId,sourcePath,sourceNoteId) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id,owner,shop,value.origin,value.title,value.kind,value.scope,value.mime,value.bytes.length,digest,value.version??1,
      new Date().toISOString(),value.sessionId??null,value.draftId??null,value.turnId??null,value.sourcePath??null,value.sourceNoteId??null);
  return id;
}

/** 笔记版本与实际来源。历史笔记补发不重新关联已退出的会话。 */
interface WorkspaceNote {
  noteId:string; revision:number; title:string; markdown:string; scope?:WorkspaceScope; sessionId?:string; turnId?:string;
}
/** 用调用者持有的同一 SQLite 事务写入笔记版本，使业务笔记与资料目录一起可见。 */
export function insertWorkspaceNote(db:DatabaseSync,owner:string,shop:string,note:WorkspaceNote):string {
  if (note.sessionId && !hasWorkspaceSession(db, owner, shop, note.sessionId)) {
    throw new ShopError(404, "未找到当前门店的会话。");
  }
  return insertWorkspaceItem(db,owner,shop,{origin:"note/"+note.noteId+"/"+note.revision,title:note.title,
    kind:"note",scope:note.scope??"shop",mime:"text/markdown",bytes:Buffer.from(note.markdown),
    sessionId:note.sessionId,turnId:note.turnId,sourceNoteId:note.noteId,version:note.revision});
}
