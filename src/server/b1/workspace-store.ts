/** 经营资料的不可变内容和范围索引。门店授权、草稿绑定和版本关联由服务端完成。 */
import { createHash, randomUUID } from "node:crypto";
import { basename, extname } from "node:path/posix";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { WorkspaceItem, WorkspaceKind, WorkspaceScope } from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";
import { chatSchema } from "./chat-store";
import { transaction } from "./host-chat-store";

import { workspaceFileLimit, workspaceKinds, workspaceMimes, workspaceScopes } from "@/domain/b1/workspace";
export { workspaceFileLimit, workspaceMimes };
export interface WorkspaceContext { sessionId?: string; draftId?: string; via?: string }
interface Meta {
  id:string; title:string; kind:WorkspaceKind; scope:WorkspaceScope; mime:string; size:number;
  version:number; updatedAt:string; sessionId:string|null; draftId:string|null; turnId:string|null;
  sourcePath:string|null; sourceNoteId:string|null; digest:string;
}
const columns = "id,title,kind,scope,mime,size,version,updatedAt,sessionId,draftId,turnId,sourcePath,sourceNoteId,digest";

/** 在当前连接初始化工作区、业务会话及文件来源关系。 */
export function workspaceSchema(db: DatabaseSync): void {
  chatSchema(db);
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
    CREATE TABLE IF NOT EXISTS b1_workspace_recalls(
      sessionId TEXT NOT NULL,turnId TEXT NOT NULL,item TEXT NOT NULL REFERENCES b1_workspace_items(id) ON DELETE CASCADE,
      PRIMARY KEY(sessionId,turnId,item));
    CREATE TABLE IF NOT EXISTS b1_workspace_reads(
      sessionId TEXT NOT NULL,lease TEXT NOT NULL,item TEXT NOT NULL REFERENCES b1_workspace_items(id) ON DELETE CASCADE,
      path TEXT NOT NULL, PRIMARY KEY(sessionId,lease,item,path));
    CREATE TABLE IF NOT EXISTS b1_workspace_turn_refs(
      sessionId TEXT NOT NULL,turnId TEXT NOT NULL,item TEXT NOT NULL REFERENCES b1_workspace_items(id) ON DELETE CASCADE,
      PRIMARY KEY(sessionId,turnId,item));
    CREATE TABLE IF NOT EXISTS b1_workspace_capture_gaps(owner TEXT NOT NULL,shop TEXT NOT NULL,sessionId TEXT NOT NULL,
      turnId TEXT NOT NULL,path TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(owner,shop,sessionId,turnId,path));
    CREATE TABLE IF NOT EXISTS b1_workspace_captures(owner TEXT NOT NULL,shop TEXT NOT NULL,
      sessionId TEXT NOT NULL,turnId TEXT NOT NULL,PRIMARY KEY(owner,shop,sessionId,turnId));
    CREATE TABLE IF NOT EXISTS b1_workspace_drafts(owner TEXT NOT NULL,shop TEXT NOT NULL,
      draftId TEXT NOT NULL,sessionId TEXT NOT NULL,PRIMARY KEY(owner,shop,draftId));`);
}

function validContext(ctx:WorkspaceContext) {
  for (const id of [ctx.sessionId,ctx.draftId,ctx.via]) if (id !== undefined && !z.uuid().safeParse(id).success)
    throw new ShopError(422,"请选择有效的经营会话或草稿。");
}
/** 验证资料归属。保留已有共享成果依赖的原始来源，直至资料退役完成。 */
function assertSession(db: DatabaseSync, owner: string, shop: string, id: string): void {
  if (!db.prepare(`SELECT 1 FROM b1_sessions WHERE id=? AND owner=? AND scope=?
    UNION ALL SELECT 1 FROM b1_host_sessions WHERE id=? AND owner=? AND shop=?
    UNION ALL SELECT 1 FROM b1_workbook_history w WHERE w.id=? AND w.owner=? AND w.shop=?
    AND NOT EXISTS(SELECT 1 FROM b1_session_management g WHERE g.session=w.id AND g.deleted_at IS NOT NULL)`)
    .get(id,owner,shop,id,owner,shop,id,owner,shop)) throw new ShopError(404,"未找到当前门店的会话。");
}
function toItem(db:DatabaseSync,shop:string,row:Meta,ctx:WorkspaceContext): WorkspaceItem {
  const query = new URLSearchParams({id:row.id});
  if (ctx.via) query.set("via",ctx.via);
  if (ctx.sessionId) query.set("sessionId",ctx.sessionId);
  else if (ctx.draftId) query.set("draftId",ctx.draftId);
  const base="/api/merchant/shops/"+encodeURIComponent(shop)+"/diagnosis/workspace?"+query;
  const sourceIds=db.prepare("SELECT source FROM b1_workspace_sources WHERE item=? ORDER BY rowid").all(row.id).map(s=>String(s.source));
  return {id:row.id,title:row.title,kind:row.kind,scope:row.scope,mime:row.mime,size:row.size,version:row.version,
    updatedAt:row.updatedAt,sessionId:row.sessionId,turnId:row.turnId,sourcePath:row.sourcePath,sourceNoteId:row.sourceNoteId,
    sourceIds,url:base+"&format=preview",downloadUrl:base+"&format=download"};
}
function visibleRow(db:DatabaseSync,owner:string,shop:string,ctx:WorkspaceContext,id:string): Meta {
  const row=db.prepare(`SELECT ${columns} FROM b1_workspace_items i WHERE id=? AND owner=? AND shop=? AND
      (scope='shop' OR sessionId=? OR draftId=? OR EXISTS(
        SELECT 1 FROM b1_workspace_sources e JOIN b1_workspace_items p ON p.id=e.item
        WHERE p.id=? AND p.owner=i.owner AND p.shop=i.shop AND (p.scope='shop' OR p.sessionId=? OR p.draftId=?) AND e.source=i.id))`)
    .get(id,owner,shop,ctx.sessionId??null,ctx.draftId??null,ctx.via??null,ctx.sessionId??null,ctx.draftId??null) as unknown as Meta|undefined;
  if (!row) throw new ShopError(404,"找不到这份资料，或它仅用于其他会话。");
  return row;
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

export function listWorkspace(owner:string,shop:string,ctx:WorkspaceContext,scope:"all"|WorkspaceScope,q=""):WorkspaceItem[] {
  requireOwnedShop(owner,shop); validContext(ctx);
  return withShopDb(db=>{
    workspaceSchema(db);
    if (ctx.sessionId) assertSession(db,owner,shop,ctx.sessionId);
    const rows=db.prepare(`SELECT ${columns} FROM b1_workspace_items i WHERE owner=? AND shop=? AND
      ((? IN ('all','shop') AND scope='shop') OR (? IN ('all','session') AND (sessionId=? OR draftId=?)))
      AND instr(lower(title),lower(?))>0 AND (sourceNoteId IS NULL OR NOT EXISTS
        (SELECT 1 FROM b1_workspace_items n WHERE n.shop=i.shop AND n.owner=i.owner AND n.sourceNoteId=i.sourceNoteId
         AND n.version>i.version AND (n.scope='shop' OR n.sessionId=? OR n.draftId=?)))
      ORDER BY updatedAt DESC,id`).all(owner,shop,scope,scope,ctx.sessionId??null,ctx.draftId??null,q.slice(0,200),
        ctx.sessionId??null,ctx.draftId??null) as unknown as Meta[];
    return rows.map(row=>toItem(db,shop,row,ctx));
  });
}
/** 在调用方的授权连接内解析文件版本和可回看的来源，不读取原件。 */
export function workspaceItemIn(db: DatabaseSync, owner: string, shop: string, ctx: WorkspaceContext, id: string): WorkspaceItem {
  return toItem(db, shop, visibleRow(db, owner, shop, ctx, id), ctx);
}

/** 由已授权的门店和会话复查实际版本，下载与工具读取共用相同的可见性条件。 */
export function workspaceBytesIn(db: DatabaseSync, owner: string, shop: string, ctx: WorkspaceContext, id: string): Buffer {
  const row = visibleRow(db, owner, shop, ctx, id);
  const bytes = db.prepare("SELECT bytes FROM b1_workspace_blobs WHERE digest=?").get(row.digest)?.bytes;
  if (!(bytes instanceof Uint8Array)) throw new ShopError(410, "该版本的原件已不可用。");
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

/** 查询当前用户可打开的单份资料版本。 */
export function getWorkspaceItem(owner: string, shop: string, ctx: WorkspaceContext, id: string): WorkspaceItem {
  requireOwnedShop(owner, shop);
  validContext(ctx);
  return withShopDb(
    /** 文件元数据和来源关系来自同一个门店库连接。 */
    (db: DatabaseSync): WorkspaceItem => {
      workspaceSchema(db);
      return workspaceItemIn(db, owner, shop, ctx, id);
    },
  );
}

/** 浏览器预览和下载只取已授权版本，避免重复加载同一份原件。 */
export function getWorkspaceAttachments(
  owner: string, shop: string, ctx: WorkspaceContext, ids: string[],
): { item: WorkspaceItem; bytes: Buffer }[] {
  requireOwnedShop(owner, shop);
  validContext(ctx);
  return withShopDb(
    /** 单连接逐份核验当前原件归属和字节内容。 */
    (db: DatabaseSync): { item: WorkspaceItem; bytes: Buffer }[] => {
      workspaceSchema(db);
      return [...new Set(ids)].map(
        /** 标题及预览链接与文件内容指向同一编号。 */
        (id: string): { item: WorkspaceItem; bytes: Buffer } => ({
          item: workspaceItemIn(db, owner, shop, ctx, id), bytes: workspaceBytesIn(db, owner, shop, ctx, id),
        }),
      );
    },
  );
}

/** 原件与解析产物分开，重试沿用原操作标识。 */
export async function saveWorkspaceUpload(owner:string,shop:string,ctx:WorkspaceContext,file:File,scope:WorkspaceScope,requestId:string) {
  requireOwnedShop(owner,shop); validContext(ctx);
  if (!z.uuid().safeParse(requestId).success) throw new ShopError(422,"上传标识无效。");
  if (!ctx.sessionId && !ctx.draftId && scope!=="shop") throw new ShopError(422,"请先选择会话或门店范围。");
  const title=basename(file.name.replaceAll("\\","/")).trim();
  const mime=workspaceMimes[extname(title).toLowerCase()];
  if (!mime || !title || title.length>240 || /[\p{Cc}]/u.test(title)) throw new ShopError(422,"不支持该文件名或资料类型。");
  if (!file.size || file.size>workspaceFileLimit) throw new ShopError(413,"请选择非空且不超过 16 MiB 的文件。");
  const bytes=Buffer.from(await file.arrayBuffer());
  return withShopDb(db=>{
    workspaceSchema(db);
    return transaction(db,()=>{
      if (ctx.sessionId) assertSession(db,owner,shop,ctx.sessionId);
      const bound=ctx.draftId?db.prepare("SELECT sessionId FROM b1_workspace_drafts WHERE owner=? AND shop=? AND draftId=?")
        .get(owner,shop,ctx.draftId):null;
      if (bound && ctx.sessionId && bound.sessionId!==ctx.sessionId) throw new ShopError(409,"该草稿已属于另一场对话。");
      const sessionId=ctx.sessionId??(bound?String(bound.sessionId):undefined);
      const draftId=sessionId?undefined:ctx.draftId;
      const origin="upload/"+(ctx.draftId??ctx.sessionId??"shop")+"/"+requestId;
      const id=insertWorkspaceItem(db,owner,shop,{origin,title,kind:"upload",scope,mime,bytes,sessionId,draftId});
      return toItem(db,shop,visibleRow(db,owner,shop,{sessionId,draftId},id),{sessionId,draftId});
    });
  });
}
/** 调用者持有写事务时，资料认领与轮次受理一起提交或回滚。 */
export function bindWorkspaceDraftIn(db: DatabaseSync, owner: string, shop: string, draftId: string, sessionId: string): void {
  validContext({draftId,sessionId});
  workspaceSchema(db);
  assertSession(db,owner,shop,sessionId);
  db.prepare("INSERT OR IGNORE INTO b1_workspace_drafts(owner,shop,draftId,sessionId) VALUES(?,?,?,?)").run(owner,shop,draftId,sessionId);
  const row=db.prepare("SELECT sessionId FROM b1_workspace_drafts WHERE owner=? AND shop=? AND draftId=?").get(owner,shop,draftId);
  if (row?.sessionId!==sessionId) throw new ShopError(409,"该草稿已在另一场对话中发送。");
  db.prepare("UPDATE b1_workspace_items SET sessionId=?,draftId=NULL WHERE owner=? AND shop=? AND draftId=?").run(sessionId,owner,shop,draftId);
}
export function bindWorkspaceDraft(owner:string,shop:string,draftId:string,sessionId:string) {
  requireOwnedShop(owner,shop);
  withShopDb(db=>transaction(db,()=>bindWorkspaceDraftIn(db,owner,shop,draftId,sessionId)));
}

export function shareWorkspaceItem(owner:string,shop:string,ctx:WorkspaceContext,id:string) {
  requireOwnedShop(owner,shop); validContext(ctx);
  return withShopDb(db=>{workspaceSchema(db); return transaction(db,()=>{
    const row=visibleRow(db,owner,shop,{sessionId:ctx.sessionId,draftId:ctx.draftId},id);
    db.prepare("UPDATE b1_workspace_items SET scope='shop' WHERE id=?").run(row.id);
    return toItem(db,shop,{...row,scope:"shop"},ctx);
  });});
}
interface WorkspaceNote {
  noteId:string; revision:number; title:string; markdown:string; scope?:WorkspaceScope; sessionId?:string; turnId?:string;
}
/** 用调用者持有的同一 SQLite 事务写入笔记版本，使业务笔记与资料目录一起可见。 */
export function insertWorkspaceNote(db:DatabaseSync,owner:string,shop:string,note:WorkspaceNote):string {
  if (note.sessionId) assertSession(db,owner,shop,note.sessionId);
  return insertWorkspaceItem(db,owner,shop,{origin:"note/"+note.noteId+"/"+note.revision,title:note.title,
    kind:"note",scope:note.scope??"shop",mime:"text/markdown",bytes:Buffer.from(note.markdown),
    sessionId:note.sessionId,turnId:note.turnId,sourceNoteId:note.noteId,version:note.revision});
}
export function saveWorkspaceNote(owner:string,shop:string,note:WorkspaceNote) {
  requireOwnedShop(owner,shop);
  return withShopDb(db=>{workspaceSchema(db);return transaction(db,()=>{
    const id=insertWorkspaceNote(db,owner,shop,note);
    return toItem(db,shop,visibleRow(db,owner,shop,{sessionId:note.sessionId},id),{sessionId:note.sessionId});
  });});
}

/** 与删除会话同一事务；显式共享的成果继续引用其不可变依据，私有备份不进入门店目录。 */
export function purgeWorkspaceSession(db:DatabaseSync,owner:string,shop:string,sessionId:string) {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='b1_workspace_items'").get()) return;
  const digests=db.prepare("SELECT DISTINCT digest FROM b1_workspace_items WHERE owner=? AND shop=? AND scope='session' AND sessionId=?").all(owner,shop,sessionId);
  db.prepare(`DELETE FROM b1_workspace_items WHERE owner=? AND shop=? AND scope='session' AND sessionId=?
    AND id NOT IN(SELECT e.source FROM b1_workspace_sources e JOIN b1_workspace_items p ON p.id=e.item WHERE p.scope='shop')`)
    .run(owner,shop,sessionId);
  // 留下的私有依据只能经共享报告访问，删除后不能使用旧 sessionId 绕开。
  db.prepare("UPDATE b1_workspace_items SET sessionId=NULL WHERE owner=? AND shop=? AND sessionId=? AND scope='session'").run(owner,shop,sessionId);
  db.prepare("DELETE FROM b1_workspace_inputs WHERE sessionId=?").run(sessionId);
  db.prepare("DELETE FROM b1_workspace_turn_refs WHERE sessionId=?").run(sessionId);
  db.prepare("DELETE FROM b1_workspace_reads WHERE sessionId=?").run(sessionId);
  db.prepare("DELETE FROM b1_workspace_recalls WHERE sessionId=?").run(sessionId);
  db.prepare("DELETE FROM b1_workspace_capture_gaps WHERE owner=? AND shop=? AND sessionId=?").run(owner,shop,sessionId);
  db.prepare("DELETE FROM b1_workspace_captures WHERE owner=? AND shop=? AND sessionId=?").run(owner,shop,sessionId);
  db.prepare("DELETE FROM b1_workspace_drafts WHERE owner=? AND shop=? AND sessionId=?").run(owner,shop,sessionId);
  const discard=db.prepare("DELETE FROM b1_workspace_blobs WHERE digest=? AND NOT EXISTS(SELECT 1 FROM b1_workspace_items WHERE digest=?)");
  for(const row of digests)discard.run(row.digest,row.digest);
}

/** 只有 Host 入队失败并撤回空会话后，恢复最初从该草稿提交的上传文件。 */
export function releaseWorkspaceDraft(owner:string,shop:string,draftId:string,sessionId:string) {
  requireOwnedShop(owner,shop);validContext({draftId,sessionId});
  withShopDb(db=>{workspaceSchema(db);transaction(db,()=>{
    if(db.prepare("SELECT 1 FROM b1_host_sessions WHERE id=?").get(sessionId))return;
    const removed=db.prepare("DELETE FROM b1_workspace_drafts WHERE owner=? AND shop=? AND draftId=? AND sessionId=?")
      .run(owner,shop,draftId,sessionId);
    if(removed.changes)db.prepare("UPDATE b1_workspace_items SET sessionId=NULL,draftId=? WHERE owner=? AND shop=? AND sessionId=? AND origin LIKE ?")
      .run(draftId,owner,shop,sessionId,"upload/"+draftId+"/%");
  });});
}

const directoryEntry = z.strictObject({
  id: z.uuid(), title: z.string(), kind: z.enum(workspaceKinds), scope: z.enum(workspaceScopes),
  size: z.int().nonnegative(), version: z.int().positive(), updatedAt: z.string(), mime: z.string(),
});

/** 按当前会话和可选文件清单搜索有限的目录项。额外一条只用于判断结果是否被截断。 */
export function searchWorkspaceForAgent(
  owner: string, shop: string, sessionId: string, query: string, kind?: WorkspaceKind,
  allowedFileIds?: readonly string[], limit: 10 | 11 = 10,
): z.infer<typeof directoryEntry>[] {
  requireOwnedShop(owner, shop);
  return withShopDb(
    /** 目录不传正文，只允许在可见的笔记中匹配内容。 */
    (db: DatabaseSync): z.infer<typeof directoryEntry>[] => {
      workspaceSchema(db);
      assertSession(db, owner, shop, sessionId);
      const keyword=query.trim().slice(0,160);
      const allowlist=allowedFileIds===undefined?null:JSON.stringify(allowedFileIds);
      const rows = db.prepare(`SELECT i.id,i.title,i.kind,i.scope,i.size,i.version,i.updatedAt,i.mime
        FROM b1_workspace_items i WHERE i.owner=? AND i.shop=? AND (i.scope='shop' OR i.sessionId=?)
          AND (? IS NULL OR i.id IN (SELECT value FROM json_each(?)))
          AND (? IS NULL OR i.kind=?) AND (instr(lower(i.title),lower(?))>0 OR
            (i.kind='note' AND EXISTS(SELECT 1 FROM b1_workspace_blobs b WHERE b.digest=i.digest
               AND instr(lower(CAST(b.bytes AS TEXT)),lower(?))>0)))
          AND (? IS NOT NULL OR i.sourceNoteId IS NULL OR NOT EXISTS(SELECT 1 FROM b1_workspace_items n
            WHERE n.shop=i.shop AND n.owner=i.owner AND n.sourceNoteId=i.sourceNoteId AND n.version>i.version
              AND (n.scope='shop' OR n.sessionId=?)))
        ORDER BY instr(lower(i.title),lower(?))>0 DESC,i.updatedAt DESC LIMIT ?`)
        .all(owner,shop,sessionId,allowlist,allowlist,kind??null,kind??null,keyword,keyword,allowlist,sessionId,keyword,limit);
      return z.array(directoryEntry).parse(rows);
    },
  );
}

/** 工具实际打开过的资料区别于用户附加和报告明确引用。 */
export function registerWorkspaceRead(owner:string,shop:string,sessionId:string,lease:string,item:string,path:string) {
  requireOwnedShop(owner,shop);
  withShopDb(db=>{workspaceSchema(db);transaction(db,()=>{
    if(!db.prepare("SELECT 1 FROM b1_host_sessions WHERE id=? AND owner=? AND shop=? AND lease=? AND until_ms>?")
      .get(sessionId,owner,shop,lease,Date.now()))throw new ShopError(409,"本轮经营诊断已结束。");
    visibleRow(db,owner,shop,{sessionId},item);
    db.prepare("INSERT OR IGNORE INTO b1_workspace_reads(sessionId,lease,item,path) VALUES(?,?,?,?)").run(sessionId,lease,item,path);
  });});
}

/** 仅登记当前轮真正注入的固定笔记版本。召回不会自动升级为结论依据。 */
export function linkWorkspaceRecall(owner:string,shop:string,sessionId:string,turnId:string,ids:readonly string[]) {
  if(!ids.length)return;
  requireOwnedShop(owner,shop);
  withShopDb(db=>{workspaceSchema(db);transaction(db,()=>{
    assertSession(db,owner,shop,sessionId);
    const insert=db.prepare("INSERT OR IGNORE INTO b1_workspace_recalls(sessionId,turnId,item) VALUES(?,?,?)");
    for(const id of new Set(ids)) {
      if(visibleRow(db,owner,shop,{sessionId},id).kind!=="note")throw new ShopError(422,"召回对象必须是经营笔记。");
      insert.run(sessionId,turnId,id);
    }
  });});
}

/** 在受理事务内复核不可变文件版本并登记该轮提供的资料，越店或越会话时整轮回滚。 */
export function bindRunFiles(
  db: DatabaseSync, owner: string, shop: string, sessionId: string, turnId: string, ids: string[],
): void {
  workspaceSchema(db);
  assertSession(db, owner, shop, sessionId);
  const insert = db.prepare("INSERT INTO b1_workspace_inputs(sessionId,turnId,item) VALUES(?,?,?)");
  for (const id of ids) {
    visibleRow(db, owner, shop, { sessionId }, id);
    insert.run(sessionId, turnId, id);
  }
}

/** 只为当前轮的不可变版本生成模型可见目录。文件字节必须由授权工具另行读取。 */
export function runFiles(db: DatabaseSync, owner: string, shop: string, sessionId: string, turnId: string):
  { id: string; title: string; version: number; mime: string }[] {
  const items = [];
  const selected = db.prepare("SELECT item FROM b1_workspace_inputs WHERE sessionId=? AND turnId=? ORDER BY rowid")
    .all(sessionId, turnId);
  for (const row of selected) {
    const { id, title, version, mime } = visibleRow(db, owner, shop, { sessionId }, String(row.item));
    items.push({ id, title, version, mime });
  }
  return items;
}
