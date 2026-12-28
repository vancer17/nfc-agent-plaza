/** B1 资料空间的实读和引用回看，保留旧 Host 已归档文件的读取能力。 */
import type { DatabaseSync } from "node:sqlite";
import { basename, extname } from "node:path/posix";
import type { WorkspaceItem } from "@/domain/b1/workspace";
import { requireOwnedShop, withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { transaction } from "./host-chat-store";
import { boundedReportFile, listReportFiles, ownedArtifactPrefix, safeArtifactPath, selectReport } from "./report-files";
import { getWorkspaceAttachments, getWorkspaceItem, insertWorkspaceItem, workspaceItemIn, workspaceMimes, workspaceSchema } from "./workspace-store";

const html=/\.html?$/i;
const useful=/\.(?:csv|xlsx|md|pdf|docx|png|jpe?g|webp|json|txt|html?)$/i;
const processFolder=/^(?:data\/(?:processed|raw)|report_data|charts?|tables?|outputs?|reports?|runs)\//i;

function stored(owner:string,shop:string,sessionId:string,turnId:string) {
  return withShopDb(db=>{
    workspaceSchema(db);
    return Boolean(db.prepare("SELECT 1 FROM b1_workspace_captures WHERE owner=? AND shop=? AND sessionId=? AND turnId=?")
      .get(owner,shop,sessionId,turnId));
  });
}

function captureState(owner:string,shop:string,sessionId:string,turnId:string) {
  return withShopDb(db=>{
    workspaceSchema(db);
    const keys=[owner,shop,sessionId,turnId];
    const files=db.prepare("SELECT sourcePath AS path,kind FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND turnId=? AND sourcePath IS NOT NULL").all(...keys);
    const gaps=db.prepare("SELECT path FROM b1_workspace_capture_gaps WHERE owner=? AND shop=? AND sessionId=? AND turnId=?").all(...keys);
    return {files:new Map(files.map(row=>[String(row.path),String(row.kind)])),gaps:new Set(gaps.map(row=>String(row.path))),
      done:Boolean(db.prepare("SELECT 1 FROM b1_workspace_captures WHERE owner=? AND shop=? AND sessionId=? AND turnId=?").get(...keys))};
  });
}
/** 当前轮次按相对路径固定可复核的文件。重试仅读取缺项，已经交付的版本和字节不再替换。 */
export async function captureWorkspaceTurn(owner:string,shop:string,sessionId:string,turnId:string,references:string[],signal:AbortSignal,knownManifest?:Awaited<ReturnType<typeof listReportFiles>>,retryPath?:string) {
  requireOwnedShop(owner,shop);
  if (!/^[\w-]{1,160}$/.test(turnId)) throw new ShopError(400,"分析轮次无效。");
  const before=captureState(owner,shop,sessionId,turnId);
  if (before.done && !before.gaps.size) return {archivedCount:before.files.size,missingCount:0};
  const prefix=ownedArtifactPrefix(owner,shop,sessionId);
  const manifest=knownManifest??await listReportFiles(prefix,signal);
  const own=manifest.filter(file=>file.chat_id===turnId);
  const knownPaths=new Set(own.map(file=>file.path));
  const previous=[...before.files.keys()].filter(path=>!knownPaths.has(path)).map(path=>({path,chat_id:turnId}));
  const report=selectReport([...own,...previous],turnId,references);
  const primary=report?.html?.path??report?.nativeWorkbook?.path;
  const outputs=new Set([primary,...references.filter(path=>/\.(xlsx|pdf|docx|md)$/i.test(path) && (!path.includes("/") || /^(reports?|outputs?)\//i.test(path)))]);
  for(const [path,kind] of before.files)if(kind==="result")outputs.add(path);
  const bases=new Set([...(report?.data??[]).map(f=>f.path),...references]);
  if (report?.nativeWorkbook) bases.add(report.nativeWorkbook.path);
  const files=own.filter(file=>outputs.has(file.path)||bases.has(file.path)||(processFolder.test(file.path)&&useful.test(file.path)));
  // 单个轮次在同一 Host 清单中可能重复登记同一路径，只索引工作区实际可读取的相对路径。
  const unique=[...new Map(files.map(file=>[file.path,file])).values()];
  const pending=unique.filter(file=>(!retryPath || retryPath===file.path) && !before.files.has(file.path) && (!before.done || before.gaps.has(file.path)));
  const frozen=new Map<string,Buffer>();
  const missing=new Map<string,string>();
  for(const file of pending){
    try {frozen.set(file.path,await boundedReportFile(prefix,file,signal));}
    catch(error){
      if(signal.aborted)throw error;
      const status=error instanceof ShopError?error.status:0;
      missing.set(file.path,status===413?"超过单文件归档大小":status===404||status===410?"原生会话已无此文件":"原生文件暂时无法读取，可重试");
    }
  }
  if(frozen.size){
    const after=new Map((await listReportFiles(prefix,signal)).map(file=>[file.path,file]));
    for(const file of pending){
      const now=after.get(file.path);
      if(frozen.has(file.path) && (!now || now.chat_id!==turnId || now.id!==file.id || now.updated_at!==file.updated_at)){
        frozen.delete(file.path);
        missing.set(file.path,"读取时原生目录已更新，未能核定此轮版本");
      }
    }
  }
  // 原生目录只登记同一路径的最新轮次。没有对应条目时保留缺项，不能拿后轮文件或同名上传顶替。
  for(const path of new Set([...references,...before.gaps])){
    if((!retryPath || retryPath===path) && safeArtifactPath(path) && !before.files.has(path) && !knownPaths.has(path))
      missing.set(path,"本轮原生目录未登记此路径");
  }
  withShopDb(db=>{ workspaceSchema(db); transaction(db,()=>{
    if (!db.prepare("SELECT 1 FROM b1_host_sessions WHERE id=? AND shop=? AND owner=?").get(sessionId,shop,owner))
      throw new ShopError(404,"会话已删除。");
    const documents=new Map(db.prepare("SELECT id,sourcePath FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND turnId=? AND sourcePath IS NOT NULL")
      .all(owner,shop,sessionId,turnId).map(row=>[String(row.sourcePath),String(row.id)]));
    for (const [path,bytes] of frozen) {
      if(documents.has(path))continue;
      const mime=html.test(path)?"text/html":workspaceMimes[extname(path).toLowerCase()]??"application/octet-stream";
      const prior=db.prepare("SELECT COALESCE(MAX(version),0) AS version FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND sourcePath=?")
        .get(owner,shop,sessionId,path);
      const id=insertWorkspaceItem(db,owner,shop,{origin:"host/"+sessionId+"/"+turnId+"/"+path,version:Number(prior?.version??0)+1,
        title:basename(path),kind:outputs.has(path)?"result":"process",scope:"session",mime,bytes,sessionId,turnId,sourcePath:path});
      documents.set(path,id);
    }
    const inputs=db.prepare(`SELECT i.id,i.title,i.kind FROM b1_workspace_inputs t JOIN b1_workspace_items i ON i.id=t.item
      WHERE t.sessionId=? AND t.turnId=? AND i.owner=? AND i.shop=?`).all(sessionId,turnId,owner,shop);
    const recalls=db.prepare(`SELECT i.id,i.title,i.kind FROM b1_workspace_recalls r JOIN b1_workspace_items i ON i.id=r.item
      WHERE r.sessionId=? AND r.turnId=? AND i.owner=? AND i.shop=?`).all(sessionId,turnId,owner,shop);
    const uploadIds=new Map([...inputs,...recalls].map(item=>[String(item.id),item.kind==="note"?".md":extname(String(item.title)).toLowerCase()||".txt"]));
    const inputSources=new Set<string>();
    for(const path of references){
      const staged=path.match(/^uploads\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})(?:-\d+)?(\.[a-z0-9]{1,10})$/i);
      if(staged && uploadIds.get(staged[1])===staged[2].toLowerCase()){
        inputSources.add(staged[1]);missing.delete(path);
      }
    }
    const reads=db.prepare(`SELECT DISTINCT i.id,r.path FROM b1_workspace_reads r JOIN b1_workspace_items i ON i.id=r.item
      JOIN b1_history_turns t ON t.session=r.sessionId AND t.lease=r.lease
      WHERE t.session=? AND t.native=? AND i.owner=? AND i.shop=?`).all(sessionId,turnId,owner,shop);
    const sources=[...bases].flatMap(path=>!outputs.has(path) && documents.has(path)?[documents.get(path)!]:[]);
    sources.push(...inputSources);
    for(const row of reads)if(references.includes(String(row.path))){
      sources.push(String(row.id));missing.delete(String(row.path));
    }
    const edge=db.prepare("INSERT OR IGNORE INTO b1_workspace_sources(item,source) VALUES(?,?)");
    for (const path of outputs) {
      const id=path?documents.get(path):undefined;
      if (id) for (const source of sources) if (source!==id) edge.run(id,source);
    }
    if(primary && report?.nativeWorkbook && report.nativeWorkbook.path!==primary){
      const result=documents.get(primary),companion=documents.get(report.nativeWorkbook.path);
      if(result&&companion)edge.run(result,companion);
    }
    const keys=[owner,shop,sessionId,turnId];
    const gap=db.prepare(`INSERT INTO b1_workspace_capture_gaps(owner,shop,sessionId,turnId,path,reason) VALUES(?,?,?,?,?,?)
      ON CONFLICT(owner,shop,sessionId,turnId,path) DO UPDATE SET reason=excluded.reason`);
    const clear=db.prepare("DELETE FROM b1_workspace_capture_gaps WHERE owner=? AND shop=? AND sessionId=? AND turnId=? AND path=?");
    for (const path of documents.keys())clear.run(...keys,path);
    for (const path of before.gaps)if((!retryPath || retryPath===path) && !missing.has(path) && references.includes(path))clear.run(...keys,path);
    for (const [path,reason] of missing)if(!documents.has(path))gap.run(...keys,path,reason);
    // 即使正文没有交付正式文件，也能区分本轮明确引用与仅提供的文件。
    const ref=db.prepare("INSERT OR IGNORE INTO b1_workspace_turn_refs(sessionId,turnId,item) VALUES(?,?,?)");
    for (const source of new Set(sources)) ref.run(sessionId,turnId,source);
    db.prepare("INSERT OR IGNORE INTO b1_workspace_captures(owner,shop,sessionId,turnId) VALUES(?,?,?,?)").run(owner,shop,sessionId,turnId);
  });});
  const saved=captureState(owner,shop,sessionId,turnId);
  return {archivedCount:saved.files.size,missingCount:saved.gaps.size};
}

/** 工作台按会话回看时返回的文件、授权、实读、引用和归档缺口。 */
interface TurnFiles {
  items: WorkspaceItem[];
  inputIds: string[];
  openedIds: string[];
  sourceIds: string[];
  recalledIds: string[];
  unavailable: { path: string; reason: string }[];
  notice?: string;
}

/** 在同一连接上核对本店会话的资料和引用，避免逐个打开原件或重复查询引用关系。 */
export function workspaceTurn(owner: string, shop: string, sessionId: string, turnId: string): TurnFiles {
  requireOwnedShop(owner, shop);
  return withShopDb(
    /** 工作台的业务轮次和原生旧轮次各自以真实读取与引用记录为准。 */
    (db: DatabaseSync): TurnFiles => {
      workspaceSchema(db);
      const items = [], inputIds = [], openedIds = [], recalledIds = [], unavailable = [], gaps = [];
      const sourceIds = new Set<string>();
      for (const row of db.prepare(`SELECT id FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND turnId=?
          ORDER BY kind='result' DESC,updatedAt DESC`).iterate(owner, shop, sessionId, turnId)) {
        const item = workspaceItemIn(db, owner, shop, { sessionId }, String(row.id));
        items.push(item);
        if (item.kind === "result") for (const id of item.sourceIds) sourceIds.add(id);
      }
      const keys = [sessionId, turnId, owner, shop];
      const run = db.prepare("SELECT id FROM b1_runs WHERE session=? AND turn_id=? AND owner=? AND scope=?").get(...keys);
      for (const row of db.prepare(`SELECT t.item FROM b1_workspace_inputs t JOIN b1_workspace_items i ON i.id=t.item
        WHERE t.sessionId=? AND t.turnId=? AND i.owner=? AND i.shop=? ORDER BY t.rowid`).iterate(...keys)) {
        inputIds.push(String(row.item));
      }
      for (const row of db.prepare(`SELECT t.item,c.source FROM b1_workspace_turn_refs t JOIN b1_workspace_items i ON i.id=t.item
        LEFT JOIN b1_run_citations c ON c.run=? AND c.source=t.item
        WHERE t.sessionId=? AND t.turnId=? AND i.owner=? AND i.shop=? ORDER BY t.rowid`).iterate(run?.id ?? null, ...keys)) {
        if (run) openedIds.push(String(row.item));
        if (!run || row.source) sourceIds.add(String(row.item));
      }
      if (!run) {
        for (const row of db.prepare(`SELECT DISTINCT r.item FROM b1_workspace_reads r JOIN b1_workspace_items i ON i.id=r.item
          JOIN b1_history_turns t ON t.session=r.sessionId AND t.lease=r.lease
          WHERE t.session=? AND t.native=? AND i.owner=? AND i.shop=?`).iterate(...keys)) openedIds.push(String(row.item));
        for (const row of db.prepare(`SELECT r.item FROM b1_workspace_recalls r JOIN b1_workspace_items i ON i.id=r.item
          WHERE r.sessionId=? AND r.turnId=? AND i.owner=? AND i.shop=?`).iterate(...keys)) recalledIds.push(String(row.item));
        for (const row of db.prepare(`SELECT path,reason FROM b1_workspace_capture_gaps WHERE owner=? AND shop=?
          AND sessionId=? AND turnId=? ORDER BY path`).iterate(owner, shop, sessionId, turnId)) {
          const path = String(row.path), reason = String(row.reason);
          unavailable.push({ path, reason });
          gaps.push(path + "（" + reason + "）");
        }
      }
      const notice = gaps.length ? "以下文件未能归档" + gaps.join("、") : undefined;
      return { items, openedIds, recalledIds, unavailable, notice, sourceIds: [...sourceIds], inputIds };
    },
  );
}

/** 兼容已有报告入口和导出格式。历史会话删除后，相关附件只能沿显式保留的成果访问。 */
export function archivedReport(owner:string,shop:string,sessionId:string,turnId:string) {
  requireOwnedShop(owner,shop);
  return withShopDb(db=>{
    workspaceSchema(db);
    const rows=db.prepare(`SELECT id,sourcePath,updatedAt FROM b1_workspace_items WHERE owner=? AND shop=? AND
      sessionId=? AND turnId=? AND sourcePath IS NOT NULL`).all(owner,shop,sessionId,turnId);
    const original=rows.map(row=>({id:String(row.id),path:String(row.sourcePath),updated_at:String(row.updatedAt),chat_id:turnId,via:undefined as string|undefined}));
    const reports=db.prepare("SELECT id FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND turnId=? AND kind='result'")
      .all(owner,shop,sessionId,turnId);
    const resultPaths=new Set(original.map(row=>row.path));
    for(const report of reports){
      const extra=db.prepare(`SELECT i.id,i.sourcePath,i.updatedAt FROM b1_workspace_sources e JOIN b1_workspace_items i ON e.source=i.id
        WHERE e.item=? AND i.turnId=? AND i.sourcePath IS NOT NULL AND i.owner=? AND i.shop=?`).all(report.id,turnId,owner,shop);
      for (const r of extra) if(!resultPaths.has(String(r.sourcePath))){
        resultPaths.add(String(r.sourcePath));
        original.push({id:String(r.id),path:String(r.sourcePath),updated_at:String(r.updatedAt),chat_id:turnId,via:String(report.id)});
      }
    }
    if (!original.length && !stored(owner,shop,sessionId,turnId)) return null;
    return {files:original,read:(file:{path:string},limit=16*1024*1024)=>{
      const match=original.find(row=>row.path===file.path);
      if (!match) throw new ShopError(404,"本轮没有登记这份资料。");
      const {bytes}=getWorkspaceAttachments(owner,shop,{sessionId,via:match.via},[match.id])[0];
      if(bytes.length>limit)throw new ShopError(413,"报告文件过大，请下载原始资料。");
      return bytes;
    }};
  });
}

/** 旧会话在首次查看资料时补入仍可核对轮次的原生产物；不将已覆盖路径伪装成历史版本。 */
export async function restoreHistoricalWorkspace(owner:string,shop:string,sessionId:string,turnId:string|null,signal:AbortSignal,options:{skipRecordedGaps?:boolean;retryPath?:string}={}) {
  requireOwnedShop(owner,shop);
  const old=withShopDb(db=>{
    workspaceSchema(db);
    return db.prepare(`SELECT t.native,t.visible FROM b1_history_turns t JOIN b1_host_sessions s ON s.id=t.session
      WHERE s.owner=? AND s.shop=? AND t.session=? AND s.active='' AND s.until_ms<=? AND t.native NOT LIKE 'note-%'
        AND (? IS NULL OR t.native=?) AND (NOT EXISTS (SELECT 1 FROM b1_workspace_captures c
          WHERE c.owner=s.owner AND c.shop=s.shop AND c.sessionId=s.id AND c.turnId=t.native)
        OR (? IS NOT NULL AND EXISTS(SELECT 1 FROM b1_workspace_capture_gaps g
          WHERE g.owner=s.owner AND g.shop=s.shop AND g.sessionId=s.id AND g.turnId=t.native)))
      ORDER BY t.seq DESC`).all(owner,shop,sessionId,Date.now(),turnId,turnId,options.skipRecordedGaps?null:turnId);
  });
  if (!old.length) return;
  const manifest=await listReportFiles(ownedArtifactPrefix(owner,shop,sessionId),signal);
  const seen=new Set<string>();
  for(const row of old) {
    const native=String(row.native); if(seen.has(native))continue;
    seen.add(native);
    const visible=JSON.parse(String(row.visible)) as {answer?:string};
    const refs:string[]=[];
    for (const match of (visible.answer??"").matchAll(/\]\(<?#artifact:([^)\s>]+)>?\)/g)){
      try{refs.push(decodeURIComponent(match[1]));}catch{/* 忽略损坏的旧链接。 */}
    }
    await captureWorkspaceTurn(owner,shop,sessionId,native,refs,signal,manifest,options.retryPath);
  }
}

/** 正文的原生相对路径按轮次还原。可变的同名文件和其他会话提供的原件均不可冒用。 */
function archivedWorkspaceReference(owner:string,shop:string,sessionId:string,turnId:string,path:string) {
  requireOwnedShop(owner,shop);
  return withShopDb(db=>{
    workspaceSchema(db);
    const own=db.prepare("SELECT id,digest,mime FROM b1_workspace_items WHERE owner=? AND shop=? AND sessionId=? AND turnId=? AND sourcePath=?")
      .get(owner,shop,sessionId,turnId,path);
    // 上传回执中的文件名保留稳定版本 id；重复打开后 Host 可添加数字后缀。
    const upload=path.match(/^uploads\/([\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12})(?:-\d+)?(\.[a-z0-9]{1,10})$/i);
    const target=upload?.[1]??null, suffix=upload?.[2].toLowerCase();
    if(!target && own) return {ctx:{sessionId},id:String(own.id)};
    const staged=target?db.prepare(`SELECT i.id,i.title,i.kind,i.digest,i.mime FROM b1_workspace_items i WHERE i.owner=? AND i.shop=? AND i.id=? AND
      (EXISTS(SELECT 1 FROM b1_workspace_inputs a WHERE a.sessionId=? AND a.turnId=? AND a.item=i.id) OR
       EXISTS(SELECT 1 FROM b1_workspace_reads r JOIN b1_history_turns t ON t.session=r.sessionId AND t.lease=r.lease
         WHERE r.item=i.id AND r.path=? AND t.session=? AND t.native=?) OR
       EXISTS(SELECT 1 FROM b1_workspace_recalls c WHERE c.item=i.id AND c.sessionId=? AND c.turnId=?))`)
      .get(owner,shop,target,sessionId,turnId,path,sessionId,turnId,sessionId,turnId):null;
    // Host 有时会把上传原件再次登记为过程文件。仅在读取范围和内容版本均可核对时还原其身份。
    if(staged && (!own || (own.digest===staged.digest && own.mime===staged.mime)) && (staged.kind==="note"?".md":extname(String(staged.title)).toLowerCase()||".txt")===suffix)
      return {ctx:{sessionId},id:String(staged.id)};
    if(own) return {ctx:{sessionId},id:String(own.id)};
    const shared=db.prepare(`SELECT i.id,i.title,i.kind,p.id AS via FROM b1_workspace_sources e
      JOIN b1_workspace_items i ON i.id=e.source JOIN b1_workspace_items p ON p.id=e.item
      WHERE p.owner=? AND p.shop=? AND p.sessionId=? AND p.turnId=? AND p.scope='shop' AND
        (i.id=? OR (i.sourcePath=? AND i.turnId=p.turnId))`).get(owner,shop,sessionId,turnId,target,path);
    if(shared && (!target || (shared.kind==="note"?".md":extname(String(shared.title)).toLowerCase()||".txt")===suffix))
      return {ctx:{sessionId,via:String(shared.via)},id:String(shared.id)};
    return null;
  });
}

export function archivedWorkspacePath(owner:string,shop:string,sessionId:string,turnId:string,path:string) {
  const ref=archivedWorkspaceReference(owner,shop,sessionId,turnId,path);
  return ref?getWorkspaceAttachments(owner,shop,ref.ctx,[ref.id])[0]:null;
}

/** 只投影本轮可见正文实际引用的版本。读取清单不会下载图片字节。 */
export function turnMedia(owner:string,shop:string,sessionId:string,turnId:string) {
  requireOwnedShop(owner,shop);
  const record=withShopDb(db=>{
    workspaceSchema(db);
    return db.prepare(`SELECT t.visible FROM b1_history_turns t JOIN b1_host_sessions s ON s.id=t.session
      WHERE s.owner=? AND s.shop=? AND t.session=? AND t.native=? ORDER BY t.seq DESC LIMIT 1`).get(owner,shop,sessionId,turnId);
  });
  const state=captureState(owner,shop,sessionId,turnId);
  const answer=record?(JSON.parse(String(record.visible)) as {answer?:string}).answer:"";
  const paths=new Set<string>();
  for(const match of (answer??"").matchAll(/\]\(<?#artifact:([^)\s>]+)>?\)/g)){
    try {const path=decodeURIComponent(match[1]);if(safeArtifactPath(path))paths.add(path);}catch{/* 旧文本含有无效转义。 */}
  }
  const links=[...paths].map(path=>{
    const ref=archivedWorkspaceReference(owner,shop,sessionId,turnId,path);
    return {path,item:ref?getWorkspaceItem(owner,shop,ref.ctx,ref.id):null};
  });
  const gaps=withShopDb(db=>db.prepare("SELECT path, reason FROM b1_workspace_capture_gaps WHERE owner=? AND shop=? AND sessionId=? AND turnId=?")
    .all(owner,shop,sessionId,turnId).map(row=>({path:String(row.path),reason:String(row.reason)})));
  return {captured:state.done,links,gaps};
}
