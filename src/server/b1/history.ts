/** 私有经营会话目录。读取本店已授权的可见记录不会推进任务或刷新门店分析快照。 */
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { B1Period } from "@/domain/b1/evidence";
import type { HistoryDetail,HistoryExchange,HistoryItem,HistoryStatus } from "@/domain/b1/history";
import { purgeWorkspaceSession } from "./workspace-store";
import type { WorkbookReport } from "@/domain/b1/workbook";
import { ShopError } from "@/server/shops/http";
import { withShopDb } from "@/server/shops/store";
import { historySchema, historyTitle, transaction } from "./host-chat-store";
import { reserveTitle,startNaming,titlePendingMs } from "./history-title";
import { deleteNativeHistory } from "./host-chat";
import type { PendingClarification } from "./host-chat-events";
import { legacyHeader,readLegacyTurns } from "./history-legacy";

type Management = {display_title:string|null;title_state:string|null;requested_ms:number|null;
  pinned_at:string|null;archived_at:string|null;deleted_at:string|null};
type HostEntry = Management & {
  id:string;period:B1Period;as_of:string;upstream:string;title:string|null;updated_at:string|null;
  status:HistoryStatus|null;pending:string|null;until_ms:number;legacy:number|null;active:string;
};
type WorkbookEntry = Management & {id:string;title:string;file_name:string|null;period:B1Period;as_of:string;updated_at:string;payload?:string};
type StoredTurn = {native:string;reply_to:string|null;visible:string};
type WorkbookInput = NonNullable<HistoryDetail["workbook"]> & {owner:string;shop:string;period:B1Period;asOf:string;requestId?:string};

const fields="g.display_title,g.title_state,g.requested_ms,g.pinned_at,g.archived_at,g.deleted_at";
const fileNameField="json_extract(nullif(w.payload,''),'$.fileName') AS file_name";
const workbookSelect=`SELECT w.*, ${fileNameField}, ${fields} FROM b1_workbook_history w LEFT JOIN b1_session_management g ON g.session=w.id`;
const hostSelect = `SELECT s.id,s.period,s.as_of,s.upstream,s.pending,s.active,s.until_ms,
  m.title,m.updated_at,m.status,m.legacy,${fields} FROM b1_host_sessions s
  LEFT JOIN b1_history_meta m ON m.session=s.id
  LEFT JOIN b1_session_management g ON g.session=s.id
  WHERE s.owner=? AND s.shop=? AND s.datasource=? AND coalesce(m.status,'legacy')!='empty'`;
function sourceId(shop:string) {
  return process.env.B1_HOST_SHOP_ID===shop ? process.env.B1_HOST_DATASOURCE_ID || "" : "";
}
function management(row:Management) {
  return {
    ...(row.pinned_at ? {pinnedAt:row.pinned_at} : {}),
    ...(row.archived_at ? {archivedAt:row.archived_at} : {}),
    ...(row.title_state==="pending" && (row.requested_ms||0)+titlePendingMs>Date.now() ? {titlePending:true} : {}),
  };
}
function hostItem(row:HostEntry):HistoryItem {
  const pending:PendingClarification|null=row.pending ? JSON.parse(row.pending) : null;
  let status=row.status || "legacy";
  if (row.until_ms>Date.now()) status="running";
  else if (pending) status=pending.expiresAt && Date.parse(pending.expiresAt)<=Date.now() ? "expired" : "waiting";
  else if (status==="running" || status==="waiting") status="interrupted";
  return {id:row.id,kind:"diagnosis",title:row.display_title||row.title||"历史经营诊断",...management(row),period:row.period,asOf:row.as_of,
    updatedAt:row.updated_at||row.as_of,status};
}
function workbookItem(row:WorkbookEntry):HistoryItem {
  return {id:row.id,kind:"workbook",...(row.file_name ? {fileName:row.file_name} : {}),title:row.display_title||row.title,...management(row),period:row.period,asOf:row.as_of,updatedAt:row.updated_at,status:"done"};
}
function workbookDetail(row:WorkbookEntry):HistoryDetail {
  return {...workbookItem(row),turns:[],workbook:JSON.parse(row.payload!) as NonNullable<HistoryDetail["workbook"]>};
}

export function listHistory(owner:string,shop:string,archived=false):HistoryItem[] {
  return withShopDb(db=>{
    historySchema(db);
    const source=sourceId(shop);
    const filter=archived ? "g.archived_at IS NOT NULL" : "g.archived_at IS NULL";
    const hosted=source ? db.prepare(hostSelect+" AND "+filter).all(owner,shop,source) as HostEntry[] : [];
    const files=db.prepare(`SELECT w.id,w.title,w.period,w.as_of,w.updated_at,${fileNameField},${fields} FROM b1_workbook_history w LEFT JOIN b1_session_management g ON g.session=w.id WHERE w.owner=? AND w.shop=? AND g.deleted_at IS NULL AND ${filter}`)
      .all(owner,shop) as WorkbookEntry[];
    return [...hosted.map(hostItem),...files.map(workbookItem)].sort((a,b)=>(b.pinnedAt||"").localeCompare(a.pinnedAt||"") || b.updatedAt.localeCompare(a.updatedAt)||b.id.localeCompare(a.id));
  });
}

/** 目录正常只读本地索引。首次遇到升级前的记录时，限时补全旧标题，Host 离线也能打开目录。 */
export async function loadHistory(owner:string,shop:string,requestSignal:AbortSignal,archived=false) {
  const source=sourceId(shop);
  if (source && !archived) {
    const missing=withShopDb(db=>{
      historySchema(db);
      return db.prepare(`SELECT s.id,s.upstream FROM b1_host_sessions s LEFT JOIN b1_history_meta m ON s.id=m.session
        WHERE s.owner=? AND s.shop=? AND s.datasource=? AND m.session IS NULL ORDER BY s.rowid DESC LIMIT 12`)
        .all(owner,shop,source) as {id:string;upstream:string}[];
    });
    const signal=AbortSignal.any([requestSignal,AbortSignal.timeout(2500)]);
    for (let i=0;i<missing.length && !signal.aborted;i+=4) {
      await Promise.allSettled(missing.slice(i,i+4).map(async row=>{
        const info=await legacyHeader(row.upstream,source,signal);
        if (info) withShopDb(db=>db.prepare(`INSERT INTO b1_history_meta(session,title,updated_at,status,legacy)
          SELECT ?,?,?,'legacy',1 WHERE EXISTS (SELECT 1 FROM b1_host_sessions WHERE id=?) ON CONFLICT(session) DO NOTHING`).run(row.id,info.title,info.updatedAt,row.id));
      }));
    }
  }
  return listHistory(owner,shop,archived);
}

function storedSubmission(db:DatabaseSync,owner:string,shop:string,requestId:string) {
  const row=db.prepare(workbookSelect+" WHERE w.owner=? AND w.shop=? AND w.request_id=?")
    .get(owner,shop,requestId) as WorkbookEntry|undefined;
  if (row?.deleted_at) throw new ShopError(410,"这次报表查询已被删除，如需再次分析请新建查询。");
  return row ? workbookDetail(row) : null;
}
export function lookupWorkbookSubmission(owner:string,shop:string,requestId:string):HistoryDetail|null {
  return withShopDb(db=>{
    historySchema(db);
    return storedSubmission(db,owner,shop,requestId);
  });
}
export function saveWorkbookHistory(input:WorkbookInput):HistoryDetail {
  const id=randomUUID(),updatedAt=new Date().toISOString();
  const workbook:{fileName:string;question:string;report:WorkbookReport}={fileName:input.fileName,question:input.question,report:input.report};
  const inserted=withShopDb(db=>{
    historySchema(db);
    return transaction(db,()=>{
      const saved=db.prepare(`INSERT INTO b1_workbook_history(id,owner,shop,period,as_of,updated_at,request_id,title,payload)
        VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(owner,shop,request_id) DO NOTHING`)
        .run(id,input.owner,input.shop,input.period,input.asOf,updatedAt,input.requestId??null,historyTitle(input.question),JSON.stringify(workbook));
      if (saved.changes) reserveTitle(db,id);
      return Boolean(saved.changes);
    });
  });
  if (inserted) startNaming(id,"workbook",input.question);
  return withShopDb(db=>{
    if (input.requestId) return storedSubmission(db,input.owner,input.shop,input.requestId)!;
    return workbookDetail(db.prepare(workbookSelect+" WHERE w.id=? AND g.deleted_at IS NULL").get(id) as WorkbookEntry);
  });
}

function readOwned(db:DatabaseSync,owner:string,shop:string,id:string) {
  const workbook=db.prepare(workbookSelect+" WHERE w.id=? AND w.owner=? AND w.shop=? AND g.deleted_at IS NULL")
    .get(id,owner,shop) as WorkbookEntry|undefined;
  if (workbook) return {workbook};
  const source=sourceId(shop);
  const row=source && db.prepare(hostSelect+" AND s.id=?").get(owner,shop,source,id) as HostEntry|undefined;
  if (!row) throw new ShopError(404,"找不到本店的经营会话。");
  return {row};
}
export type HistoryAction="pin"|"unpin"|"rename"|"archive"|"restore";
export function manageHistory(owner:string,shop:string,id:string,action:HistoryAction,title?:string):HistoryItem {
  return withShopDb(db=>{
    historySchema(db);
    return transaction(db,()=>{
      readOwned(db,owner,shop,id);
      const now=new Date().toISOString();
      db.prepare("INSERT OR IGNORE INTO b1_session_management(session) VALUES(?)").run(id);
      switch(action){
        case "rename":
          if (!title || !title.trim() || title.trim().length>72 || /[\r\n]/u.test(title)) throw new ShopError(422,"会话名称需为 1 至 72 字的单行文字。");
          db.prepare("UPDATE b1_session_management SET display_title=?,title_state='manual' WHERE session=?").run(title.trim(),id);
          break;
        case "pin":
          if (!db.prepare("UPDATE b1_session_management SET pinned_at=coalesce(pinned_at,?) WHERE session=? AND archived_at IS NULL").run(now,id).changes)
            throw new ShopError(409,"恢复会话后即可置顶。");
          break;
        case "unpin": db.prepare("UPDATE b1_session_management SET pinned_at=NULL WHERE session=?").run(id);break;
        case "archive": db.prepare("UPDATE b1_session_management SET archived_at=coalesce(archived_at,?),pinned_at=NULL WHERE session=?").run(now,id);break;
        case "restore": db.prepare("UPDATE b1_session_management SET archived_at=NULL WHERE session=?").run(id);break;
      }
      const updated=readOwned(db,owner,shop,id);
      return updated.workbook ? workbookItem(updated.workbook) : hostItem(updated.row!);
    });
  });
}

/** 先停止并删除原生会话，再移除所有 B1 运行映射。单表只保留提交编号以免网络重放恢复数据。 */
export async function deleteHistory(owner:string,shop:string,id:string) {
  const data=withShopDb(db=>{ historySchema(db); return readOwned(db,owner,shop,id); });
  if (data.row) {
    const {stopBeforeHistoryDeletion}=await import("./chat-runs");
    await stopBeforeHistoryDeletion(owner,shop,id);
    const latest=withShopDb(db=>readOwned(db,owner,shop,id)).row;
    if(latest) await deleteNativeHistory(id,latest.upstream,latest.active);
  }
  withShopDb(db=>transaction(db,()=>{
    purgeWorkspaceSession(db,owner,shop,id);
    if (data.workbook) {
      db.prepare(`INSERT INTO b1_session_management(session,deleted_at) VALUES(?,?)
        ON CONFLICT(session) DO UPDATE SET deleted_at=excluded.deleted_at,display_title=NULL,title_state='deleted',pinned_at=NULL,archived_at=NULL`)
        .run(id,new Date().toISOString());
      db.prepare("UPDATE b1_workbook_history SET title='',payload='' WHERE id=? AND owner=? AND shop=?").run(id,owner,shop);
    } else {
      db.prepare("DELETE FROM b1_history_turns WHERE session=?").run(id);
      db.prepare("DELETE FROM b1_history_meta WHERE session=?").run(id);
      db.prepare("DELETE FROM b1_host_sessions WHERE id=? AND owner=? AND shop=?").run(id,owner,shop);
      db.prepare("DELETE FROM b1_session_management WHERE session=?").run(id);
    }
  }));
}

// 系统归档回执独占正文最后一段；原来的用户文字及模型结论保留在历史原文中。
const partialArchiveReceipt="部分文件未能归档。可在「查看本次依据」查看缺失文件并重试。";
const archiveReceipts=new Set(["本轮资料尚未归档。可在「查看依据」重试。","本轮资料尚未归档。可在「查看本次依据」重试。",partialArchiveReceipt]);
function visibleTurns(db:DatabaseSync,owner:string,shop:string,session:string,stored:StoredTurn[]) {
  const turns=stored.map(t=>JSON.parse(t.visible) as HistoryExchange);
  const tails=turns.map(t=>t.answer?.split("\n\n").at(-1));
  if(!tails.some(tail=>tail && archiveReceipts.has(tail)) ||
    !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='b1_workspace_captures'").get())return turns;
  const status=db.prepare(`SELECT c.turnId,
      EXISTS(SELECT 1 FROM b1_workspace_capture_gaps g WHERE g.owner=c.owner AND g.shop=c.shop AND g.sessionId=c.sessionId AND g.turnId=c.turnId) AS missing
      FROM b1_workspace_captures c WHERE c.owner=? AND c.shop=? AND c.sessionId=?
      AND EXISTS(SELECT 1 FROM b1_workspace_items i WHERE i.owner=c.owner AND i.shop=c.shop AND i.sessionId=c.sessionId
        AND i.turnId=c.turnId AND i.sourcePath IS NOT NULL)`).all(owner,shop,session);
  const missingByTurn=new Map(status.map(r=>[String(r.turnId),Boolean(r.missing)]));
  for(const [index,turn] of turns.entries()){
    const tail=tails[index],missing=missingByTurn.get(stored[index].native);
    if(!tail || !archiveReceipts.has(tail) || missing===undefined || !turn.answer.endsWith("\n\n"+tail))continue;
    const original=turn.answer.slice(0,-tail.length-2);
    turn.answer=missing?original+"\n\n"+partialArchiveReceipt:original;
  }
  return turns;
}

export async function historyDetail(owner:string,shop:string,id:string,signal:AbortSignal):Promise<HistoryDetail> {
  if (!z.uuid().safeParse(id).success) throw new ShopError(400,"经营会话链接格式无效。");
  const data=withShopDb(db=>{
    historySchema(db);
    const {workbook,row}=readOwned(db,owner,shop,id);
    if (workbook) return {workbook};
    if (!row) throw new ShopError(404,"找不到本店的经营会话。");
    const stored=db.prepare("SELECT native,reply_to,visible FROM b1_history_turns WHERE session=? ORDER BY seq").all(id) as StoredTurn[];
    return {row,stored,turns:visibleTurns(db,owner,shop,id,stored)};
  });
  if (data.workbook) return workbookDetail(data.workbook);
  const {row,stored}=data;
  const result:HistoryDetail={...hostItem(row),turns:data.turns};
  const pending:PendingClarification|null = row.pending ? JSON.parse(row.pending) : null;
  if (row.legacy!==0) {
    const legacy=await readLegacyTurns(row.upstream,sourceId(shop),row.active,pending,stored[0],signal);
    result.turns.unshift(...legacy.turns);
    result.notice=legacy.notice;
    if (legacy.title && !row.display_title && (!row.title || row.legacy===1)) result.title=legacy.title;
    if (legacy.updatedAt && !row.updated_at) result.updatedAt=legacy.updatedAt;
    if (result.status==="legacy" && legacy.status) result.status=legacy.status;
    if (legacy.title && (legacy.title!==row.title || !row.updated_at || row.status==="legacy" && legacy.status)) {
      // 首次回看旧记录后可以在目录中识别原问题；保留已有新轮次的状态和活动时间。
      withShopDb(db=>db.prepare(`INSERT INTO b1_history_meta(session,title,updated_at,status,legacy)
        SELECT ?,?,?,?,1 WHERE EXISTS (SELECT 1 FROM b1_host_sessions WHERE id=?) ON CONFLICT(session) DO UPDATE SET title=excluded.title, status=CASE WHEN status='legacy' THEN excluded.status ELSE status END WHERE legacy=1`)
        .run(id,legacy.title,result.updatedAt,result.status,id));
    }
  }
  if (row.legacy!==0) {
    const latest=withShopDb(db=>readOwned(db,owner,shop,id)).row!;
    if (latest.display_title) result.title=latest.display_title;
    Object.assign(result,management(latest));
  }
  if (pending && !result.turns.some(t=>t.clarification?.id===pending.id)) {
    result.turns.push({question:"",progress:[],answer:pending.title,clarification:{
      id:pending.id,questions:pending.questions.map(q=>q.question),choices:pending.questions.map(q=>q.choices),
      multiSelect:pending.questions.map(q=>!!q.multiSelect),expiresAt:pending.expiresAt,
    }});
  }
  for (const turn of result.turns) {
    if (turn.clarification) turn.responded=result.status!=="waiting" || turn.clarification.id!==pending?.id;
  }
  if (result.status==="expired") result.notice="原追问已经超时，可以从这段记录重新提问。";
  if (result.status==="interrupted" && result.turns.length && !result.turns.at(-1)?.error && !result.turns.at(-1)?.turnId) {
    result.turns.at(-1)!.error="此前的分析已中断，可以继续提问。";
  }
  return result;
}
