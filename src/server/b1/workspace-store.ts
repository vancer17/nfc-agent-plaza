/** 经营资料的不可变内容和范围索引。门店授权、草稿绑定和版本关联由服务端完成。 */
import { basename, extname } from "node:path/posix";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import {
  workspaceFileLimit, workspaceKinds, workspaceMimes, workspaceScopes, type WorkspaceItem, type WorkspaceKind, type WorkspaceScope,
} from "@/domain/b1/workspace";
import { ShopError } from "@/server/shops/http";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";
import { chatSchema } from "./chat-store";
import { transaction } from "./history-store";
import { hasWorkspaceSession, insertWorkspaceItem, workspaceStorageSchema } from "./workspace-storage";
export { insertWorkspaceItem, insertWorkspaceNote } from "./workspace-storage";

const directoryEntry = z.strictObject({
  id: z.uuid(), title: z.string(), kind: z.enum(workspaceKinds), scope: z.enum(workspaceScopes),
  size: z.int().nonnegative(), version: z.int().positive(), updatedAt: z.string(), mime: z.string(),
});

/** 只有本店、当前会话、未认领草稿和已保存报告的直接来源可以在资料页打开。 */
export interface WorkspaceContext { sessionId?: string; draftId?: string; via?: string }
const metadata = directoryEntry.extend({
  sessionId: z.string().nullable(), draftId: z.string().nullable(), turnId: z.string().nullable(),
  sourcePath: z.string().nullable(), sourceNoteId: z.string().nullable(), digest: z.string(),
});
/** 仓储只读字段包含去重键与历史报告标记，向客户端交付时排除内部路径和摘要。 */
type Meta = z.infer<typeof metadata>;
const columns = Object.keys(metadata.shape).join(",");

/** 在当前连接初始化工作区、业务会话及文件来源关系。 */
export function workspaceSchema(db: DatabaseSync): void {
  chatSchema(db);
  workspaceStorageSchema(db);
}

/** 仅接受服务端分配的会话、草稿及共享报告编号。 */
function validContext(ctx: WorkspaceContext): void {
  for (const id of [ctx.sessionId,ctx.draftId,ctx.via]) if (id !== undefined && !z.uuid().safeParse(id).success)
    throw new ShopError(422,"请选择有效的经营会话或草稿。");
}
/** 草稿绑定或会话列表必须具有当前会话访问权。 */
function assertSession(db: DatabaseSync, owner: string, shop: string, id: string): void {
  if (!hasWorkspaceSession(db, owner, shop, id)) throw new ShopError(404, "未找到当前门店的会话。");
}

/** 生成基于稳定版本编号的预览及下载地址，不从文件标题或正文查找原件。 */
function toItem(db:DatabaseSync,shop:string,row:Meta,ctx:WorkspaceContext): WorkspaceItem {
  const query = new URLSearchParams({id:row.id});
  if (ctx.via) query.set("via",ctx.via);
  if (ctx.sessionId) query.set("sessionId",ctx.sessionId);
  else if (ctx.draftId) query.set("draftId",ctx.draftId);
  const base="/api/merchant/shops/"+encodeURIComponent(shop)+"/diagnosis/workspace?"+query;
  const sourceIds: string[] = [];
  if (row.kind === "result" && row.scope === "shop") {
    const sources = db.prepare(`SELECT e.source FROM b1_workspace_sources e JOIN b1_workspace_items i ON i.id=e.item
      JOIN b1_workspace_items s ON s.id=e.source AND s.owner=i.owner AND s.shop=i.shop WHERE i.id=? ORDER BY e.rowid`);
    for (const source of sources.iterate(row.id)) sourceIds.push(String(source.source));
  }
  return {id:row.id,title:row.title,kind:row.kind,scope:row.scope,mime:row.mime,size:row.size,version:row.version,
    updatedAt:row.updatedAt,sessionId:row.sessionId,turnId:row.turnId,sourceNoteId:row.sourceNoteId,
    sourceIds,url:base+"&format=preview",downloadUrl:base+"&format=download"};
}
/** 退役或删除的会话编号不再授权私有资料。共享报告仅允许逐份只读访问已登记的直接来源。 */
function visibleRow(db: DatabaseSync, owner: string, shop: string, ctx: WorkspaceContext, id: string): Meta {
  const sessionId = ctx.sessionId && hasWorkspaceSession(db, owner, shop, ctx.sessionId) ? ctx.sessionId : null;
  const row=db.prepare(`SELECT ${columns} FROM b1_workspace_items i WHERE id=? AND owner=? AND shop=? AND
      (scope='shop' OR sessionId=? OR draftId=? OR EXISTS(
        SELECT 1 FROM b1_workspace_sources e JOIN b1_workspace_items p ON p.id=e.item
        WHERE p.id=? AND p.owner=i.owner AND p.shop=i.shop AND p.scope='shop' AND p.kind='result' AND e.source=i.id))`)
    .get(id, owner, shop, sessionId, ctx.draftId ?? null, ctx.via ?? null);
  if (!row) throw new ShopError(404,"找不到这份资料，或它仅用于其他会话。");
  return metadata.parse(row);
}

/** 列出已授权范围内的资料，每本笔记仅展示当前可见的最新版本。 */
export function listWorkspace(owner:string,shop:string,ctx:WorkspaceContext,scope:"all"|WorkspaceScope,q=""):WorkspaceItem[] {
  requireOwnedShop(owner,shop); validContext(ctx);
  return withShopDb(
    /** 在同一门店库中核对会话、笔记修订和来源编号。 */
    (db: DatabaseSync): WorkspaceItem[] => {
      workspaceSchema(db);
      if (ctx.sessionId) assertSession(db,owner,shop,ctx.sessionId);
      const rows=db.prepare(`SELECT ${columns} FROM b1_workspace_items i WHERE owner=? AND shop=? AND
        ((? IN ('all','shop') AND scope='shop') OR (? IN ('all','session') AND (sessionId=? OR draftId=?)))
        AND instr(lower(title),lower(?))>0 AND (sourceNoteId IS NULL OR NOT EXISTS
          (SELECT 1 FROM b1_workspace_items n WHERE n.shop=i.shop AND n.owner=i.owner AND n.sourceNoteId=i.sourceNoteId
           AND n.version>i.version AND (n.scope='shop' OR n.sessionId=? OR n.draftId=?)))
        ORDER BY updatedAt DESC,id`).all(owner,shop,scope,scope,ctx.sessionId??null,ctx.draftId??null,q.slice(0,200),
          ctx.sessionId??null,ctx.draftId??null);
      const items: WorkspaceItem[] = [];
      for (const row of rows) items.push(toItem(db, shop, metadata.parse(row), ctx));
      return items;
    },
  );
}

/** 在调用方的授权连接内解析文件版本和可回看的来源，不读取原件。 */
export function workspaceItemIn(db: DatabaseSync, owner: string, shop: string, ctx: WorkspaceContext, id: string): WorkspaceItem {
  return toItem(db, shop, visibleRow(db, owner, shop, ctx, id), ctx);
}

/** 由已授权的门店和会话复查实际版本，下载与工具读取共用相同的可见性条件。 */
export function workspaceBytesIn(db: DatabaseSync, owner: string, shop: string, ctx: WorkspaceContext, id: string): Buffer {
  return readBytes(db, visibleRow(db, owner, shop, ctx, id));
}

/** 仅以本连接复核过的元数据查找原件，缺失或长度不符都不可当作成功下载。 */
function readBytes(db: DatabaseSync, row: Meta): Buffer {
  const bytes = db.prepare("SELECT bytes FROM b1_workspace_blobs WHERE digest=?").get(row.digest)?.bytes;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength !== row.size) throw new ShopError(410, "该版本的原件已不可用。");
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

/** 仅供服务端预览和下载。旧版标记用于已存档报告的离线绘图，存量清零后删除。 */
interface Attachment { item: WorkspaceItem; bytes: Buffer; legacy: boolean }

/** 浏览器预览和下载只取已授权版本，避免重复加载同一份原件。 */
export function getWorkspaceAttachments(
  owner: string, shop: string, ctx: WorkspaceContext, ids: string[],
): Attachment[] {
  requireOwnedShop(owner, shop);
  validContext(ctx);
  return withShopDb(
    /** 标题、预览链接与原件使用同一份已授权的版本记录。 */
    (db: DatabaseSync): Attachment[] => {
      workspaceSchema(db);
      const attachments: Attachment[] = [];
      for (const id of new Set(ids)) {
        const row = visibleRow(db, owner, shop, ctx, id);
        attachments.push({ item: toItem(db, shop, row, ctx), bytes: readBytes(db, row), legacy: row.sourcePath !== null });
      }
      return attachments;
    },
  );
}

/** 原件与解析产物分开，重试沿用原操作标识。 */
export async function saveWorkspaceUpload(owner:string,shop:string,ctx:WorkspaceContext,file:File,scope:WorkspaceScope,requestId:string): Promise<WorkspaceItem> {
  requireOwnedShop(owner,shop); validContext(ctx);
  if (!z.uuid().safeParse(requestId).success) throw new ShopError(422,"上传标识无效。");
  if (!ctx.sessionId && !ctx.draftId && scope!=="shop") throw new ShopError(422,"请先选择会话或门店范围。");
  const title=basename(file.name.replaceAll("\\","/")).trim();
  const mime=workspaceMimes[extname(title).toLowerCase()];
  if (!mime || !title || title.length>240 || /[\p{Cc}]/u.test(title)) throw new ShopError(422,"不支持该文件名或资料类型。");
  if (!file.size || file.size>workspaceFileLimit) throw new ShopError(413,"请选择非空且不超过 16 MiB 的文件。");
  const bytes=Buffer.from(await file.arrayBuffer());
  return withShopDb(
    /** 读完请求体后再获取写锁，避免上传期间阻塞其他资料操作。 */
    (db: DatabaseSync): WorkspaceItem => {
      workspaceSchema(db);
      return transaction(db,
        /** 再次检查草稿实际归属，上传与会话认领并发时只写一次。 */
        (): WorkspaceItem => {
          const bound=ctx.draftId?db.prepare("SELECT sessionId FROM b1_workspace_drafts WHERE owner=? AND shop=? AND draftId=?")
            .get(owner,shop,ctx.draftId):null;
          if (bound && ctx.sessionId && bound.sessionId!==ctx.sessionId) throw new ShopError(409,"该草稿已属于另一场对话。");
          const sessionId=ctx.sessionId??(bound?String(bound.sessionId):undefined);
          if (sessionId) assertSession(db, owner, shop, sessionId);
          const draftId=sessionId?undefined:ctx.draftId;
          const origin="upload/"+(ctx.draftId??ctx.sessionId??"shop")+"/"+requestId;
          const id=insertWorkspaceItem(db,owner,shop,{origin,title,kind:"upload",scope,mime,bytes,sessionId,draftId});
          return toItem(db,shop,visibleRow(db,owner,shop,{sessionId,draftId},id),{sessionId,draftId});
        },
      );
    },
  );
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

/** 只有直接持有会话或草稿权限才能发布，来自其他报告的间接读取授权不可用于发布。 */
export function shareWorkspaceItem(owner: string, shop: string, ctx: WorkspaceContext, id: string): WorkspaceItem {
  requireOwnedShop(owner, shop);
  validContext(ctx);
  return withShopDb(
    /** 在已授权的门店库内发布指定版本。 */
    (db: DatabaseSync): WorkspaceItem => {
      workspaceSchema(db);
      return transaction(db,
        /** 核对原范围和提升可见范围必须在同一事务完成。 */
        (): WorkspaceItem => {
          const row = visibleRow(db, owner, shop, { sessionId: ctx.sessionId, draftId: ctx.draftId }, id);
          db.prepare("UPDATE b1_workspace_items SET scope='shop' WHERE id=?").run(row.id);
          return toItem(db, shop, { ...row, scope: "shop" }, ctx);
        },
      );
    },
  );
}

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
