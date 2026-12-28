/** 经营诊断后台运行的受理、执行进程租约及事件回放。会话归属由门店范围与工作台租约共同限定。 */
import { currentRunScope, groupBindingKey, groupDatasource, runContext } from "./group-scope";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { ShopConfig } from "@/domain/shops";
import type { HistoryExchange } from "@/domain/b1/history";
import { withShopDb } from "@/server/shops/store";
import { ShopError } from "@/server/shops/http";
import { chatSchema,chatWithHost,hostRequest,DispatchUncertain,type HostCheckpoint,type Input,type RunHooks } from "./host-chat";
import { type ChatEvent,type PendingClarification } from "./host-chat-events";
import { historySchema,historyTitle,reserveHostThread,transaction,releaseThread,type HostThread } from "./host-chat-store";
import { hostDatasource } from "./host-datasource";
import { validAsOf,validPeriod } from "./validation";
import { reserveTitle,startNaming } from "./history-title";
import { bindWorkspaceDraftIn,getWorkspaceItem } from "./workspace-store";

type Status="accepted"|"running"|"stopping"|"done"|"waiting"|"failed"|"stopped";
interface Row {
  id:string; owner:string; shop:string; request_id:string; session:string; lease:string; input:string;
  created_at:string; status:Status; digest:string; checkpoint:string|null; ticket:string|null;
  native:string|null; attempt_ms:number|null; restart_ms:number; file_name:string|null; file_type:string|null; bytes:Uint8Array|null;
}
const active="('accepted','running','stopping')";
const columns="id,owner,shop,request_id,session,lease,input,created_at,status,digest,checkpoint,native";
const holdMs=30000;
const workers=(globalThis as typeof globalThis & {b1RunWorkers?:Map<string,()=>void>}).b1RunWorkers??=
  new Map<string,()=>void>();
const timers=globalThis as typeof globalThis & {b1RunPoll?:ReturnType<typeof setInterval>};

function schema(db:DatabaseSync) {
  historySchema(db);
  db.exec(`CREATE TABLE IF NOT EXISTS b1_chat_runs(
    id TEXT PRIMARY KEY,owner TEXT NOT NULL,shop TEXT NOT NULL,session TEXT NOT NULL REFERENCES b1_host_sessions(id) ON DELETE CASCADE,
    lease TEXT NOT NULL,request_id TEXT NOT NULL,digest TEXT NOT NULL,input TEXT NOT NULL,created_at TEXT NOT NULL,status TEXT NOT NULL,
    ticket TEXT,until_ms INTEGER NOT NULL DEFAULT 0,restart_ms INTEGER NOT NULL DEFAULT 0,attempt_ms INTEGER,
    checkpoint TEXT,native TEXT,file_name TEXT,file_type TEXT,bytes BLOB,UNIQUE(owner,shop,request_id));
    CREATE INDEX IF NOT EXISTS b1_chat_runs_session ON b1_chat_runs(owner,shop,session,created_at);
    CREATE INDEX IF NOT EXISTS b1_chat_runs_poll ON b1_chat_runs(status,until_ms);
    CREATE UNIQUE INDEX IF NOT EXISTS b1_chat_run_active ON b1_chat_runs(session) WHERE status IN ${active};
    CREATE TABLE IF NOT EXISTS b1_chat_run_events(run TEXT NOT NULL REFERENCES b1_chat_runs(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,event_key TEXT,payload TEXT NOT NULL,PRIMARY KEY(run,seq),UNIQUE(run,event_key));`);
}
function append(db:DatabaseSync,id:string,event:ChatEvent,key?:string) {
  db.prepare(`INSERT OR IGNORE INTO b1_chat_run_events(run,seq,event_key,payload)
    SELECT ?,COALESCE(MAX(seq),0)+1,?,? FROM b1_chat_run_events WHERE run=?`)
    .run(id,key??null,JSON.stringify(event),id);
}
function view(row:Row) {
  const input=JSON.parse(row.input) as Input;
  const checkpoint=row.checkpoint?JSON.parse(row.checkpoint) as HostCheckpoint:null;
  return {runId:row.id,sessionId:row.session,requestId:row.request_id,status:row.status,question:input.message,attachmentsOnly:input.attachmentsOnly,
    workspaceFileIds:checkpoint?.fileIds??input.workspaceFileIds??[],createdAt:row.created_at,...(row.native?{turnId:row.native}:{})};
}
function owned(db:DatabaseSync,owner:string,shop:string,id:string):Row {
  const row=db.prepare("SELECT "+columns+" FROM b1_chat_runs WHERE owner=? AND shop=? AND id=?").get(owner,shop,id);
  if(!row) throw new ShopError(404,"未找到本店的诊断轮次。");
  return row as unknown as Row;
}
export async function acceptChatRun(raw:unknown,owner:string,shop:ShopConfig,requestId:string|null,file?:File) {
  if(!z.uuid().safeParse(requestId).success) throw new ShopError(422,"请提供有效的本轮提交标识。");
  const parsed=chatSchema.safeParse(raw);
  if(!parsed.success) throw new ShopError(422,"请检查经营问题、附件和时间范围。");
  const input=parsed.data, shopId=shop.merchant.id;
  const key=groupBindingKey(owner);
  if(key && (file || input.draftId || input.workspaceFileIds || input.supplement || input.map || input.location || input.photo || input.review || input.attachmentsOnly))
    throw new ShopError(422,"所有门店仅支持经营数据问答，请切回单店使用资料。");
  if(input.photo && !file || input.review && (!file || input.photo)) throw new ShopError(422,"请选择本次需要分析的文件。");
  if(!input.sessionId && (input.answers || input.selections || input.skip || input.clarificationId)) throw new ShopError(422,"请在原会话中回答追问。");
  if(input.skip && (file || input.workspaceFileIds?.length || input.supplement || input.map)) throw new ShopError(422,"请提交资料或跳过追问。");
  const asOf=input.asOf===undefined?undefined:validAsOf(input.asOf).toISOString();
  const period=validPeriod(input.period??null), datasource=key ? groupDatasource(key) : hostDatasource(shop);
  const bytes=file?Buffer.from(await file.arrayBuffer()):null;
  const serialized=JSON.stringify(input);
  const digest=createHash("sha256").update(JSON.stringify([serialized,file?.name,file?.type])).update(bytes??"").digest("hex");
  function check(existing:Row) {
    if(existing.digest!==digest) throw new ShopError(409,"该提交标识已用于其他内容。");
    return view(existing);
  }
  const existing=withShopDb(db=>{schema(db);return db.prepare("SELECT "+columns+" FROM b1_chat_runs WHERE owner=? AND shop=? AND request_id=?")
    .get(owner,shopId,requestId!) as unknown as Row|undefined;});
  if(existing) return check(existing);
  for(const id of new Set(input.workspaceFileIds)) getWorkspaceItem(owner,shopId,{sessionId:input.sessionId,draftId:input.draftId},id);
  let nameSession=false;
  const result=withShopDb(db=>transaction(db,()=>{
    const repeated=db.prepare("SELECT "+columns+" FROM b1_chat_runs WHERE owner=? AND shop=? AND request_id=?").get(owner,shopId,requestId!) as unknown as Row|undefined;
    if(repeated) return check(repeated);
    if(input.sessionId && db.prepare(`SELECT 1 FROM b1_chat_runs WHERE owner=? AND shop=? AND session=? AND status IN ${active}`).get(owner,shopId,input.sessionId))
      throw new ShopError(409,"此会话正在处理上一轮问题。");
    const thread=reserveHostThread(db,{owner,shop:shopId,datasource,period,asOf},input.sessionId);
    if(input.draftId) bindWorkspaceDraftIn(db,owner,shopId,input.draftId,thread.id);
    const runId=randomUUID(), createdAt=new Date().toISOString();
    const exchange:HistoryExchange={runId,requestId:requestId!,question:input.message,attachmentsOnly:input.attachmentsOnly,answer:"",progress:[],recordedAt:createdAt,
      ...(input.skip?{skipped:true}:{}),...(input.workspaceFileIds?.length?{workspaceFileIds:input.workspaceFileIds}:{})};
    db.prepare(`INSERT INTO b1_chat_runs(id,owner,shop,session,lease,request_id,digest,input,created_at,status,file_name,file_type,bytes)
      VALUES(?,?,?,?,?,?,?,?,?,'accepted',?,?,?)`).run(runId,owner,shopId,thread.id,thread.lease,requestId!,digest,serialized,createdAt,file?.name??null,file?.type??null,bytes);
    db.prepare(`INSERT INTO b1_history_meta(session,updated_at,title,status,legacy) VALUES(?,?,?,'running',1)
      ON CONFLICT(session) DO UPDATE SET status='running',updated_at=excluded.updated_at,
      title=CASE WHEN title='' THEN excluded.title ELSE title END`).run(thread.id,createdAt,historyTitle(input.message));
    db.prepare("INSERT INTO b1_history_turns(session,lease,native,reply_to,visible) VALUES(?,?,'',?,?)")
      .run(thread.id,thread.lease,thread.pending?.id??null,JSON.stringify(exchange));
    if(!input.sessionId) nameSession=reserveTitle(db,thread.id);
    append(db,runId,{type:"progress",kind:"stage",text:"已收到问题，正在准备本轮分析"},"accepted");
    return view(owned(db,owner,shopId,runId));
  }));
  if(nameSession) setImmediate(()=>startNaming(result.sessionId,"diagnosis",input.message));
  schedule(result.runId);
  return result;
}

export function findRun(owner:string,shop:string,key:"session"|"request_id",value:string|null) {
  if(!z.uuid().safeParse(value).success) throw new ShopError(422,"请提供有效的会话或提交编号。");
  return withShopDb(db=>{
    schema(db);
    const row=db.prepare("SELECT "+columns+" FROM b1_chat_runs WHERE owner=? AND shop=? AND "+key+"=? ORDER BY rowid DESC LIMIT 1").get(owner,shop,value!);
    if(!row) return null;
    const v=view(row as unknown as Row);
    if(["running","stopping","accepted"].includes(v.status)) schedule(v.runId);
    return v;
  });
}
function threadFor(db:DatabaseSync,row:Row):HostThread {
  const s=db.prepare("SELECT upstream,active,as_of,pending FROM b1_host_sessions WHERE id=? AND lease=? AND owner=? AND shop=?")
    .get(row.session,row.lease,row.owner,row.shop);
  if(!s) throw new Error("lease ended");
  return {id:row.session,lease:row.lease,workerTicket:row.ticket??undefined,upstream:String(s.upstream),active:String(s.active),asOf:String(s.as_of),
    pending:s.pending?JSON.parse(String(s.pending)) as PendingClarification:null};
}
function schedule(id:string) {
  setImmediate(()=>{void execute(id).catch(()=>console.warn("[经营诊断] 后台轮次暂未完成，将继续恢复"));});
}
export function startChatRunWorker() {
  if(timers.b1RunPoll) return;
  const scan=()=>{try {
    const rows=withShopDb(db=>{
      schema(db);
      return db.prepare(`SELECT id FROM b1_chat_runs WHERE status IN ${active} AND until_ms<=? AND restart_ms<=? ORDER BY rowid LIMIT 12`).all(Date.now(),Date.now());
    });
    for(const row of rows) schedule(String(row.id));
  } catch { console.warn("[经营诊断] 后台轮次扫描未完成"); }};
  scan();
  timers.b1RunPoll=setInterval(scan,5000);
  timers.b1RunPoll.unref();
}

/** 以实际原生会话和请求正文摘要找回已发出的模型调用；未知结果不会重新 POST。 */
async function findNative(thread:HostThread,hash:string,datasource:string) {
  const response=await hostRequest("/sessions/"+encodeURIComponent(thread.upstream)+"/snapshot?limit=25",undefined,AbortSignal.timeout(8000));
  const data=await response.json();
  if(data.session?.id!==thread.upstream || data.session?.datasource_id!==datasource || !Array.isArray(data.chats))
    throw new Error("snapshot scope mismatch");
  const matches=data.chats.filter((chat:{id?:string;session_id?:string;user_input?:string})=>chat.session_id===thread.upstream &&
    typeof chat.user_input==="string" && createHash("sha256").update(chat.user_input).digest("hex")===hash &&
    typeof chat.id==="string" && /^[\w-]{1,160}$/.test(chat.id));
  return matches.length===1?String(matches[0].id):null;
}

/** 以运行 ID 领取或恢复已受理的任务，通过租约保持单一执行方，并将 Host 进度写回事件流。 */
async function execute(id:string): Promise<void> {
  if(workers.has(id)) return;
  const ticket=randomUUID(), now=Date.now();
  const claimed=withShopDb(db=>db.prepare(`UPDATE b1_chat_runs SET ticket=?,until_ms=?,status=CASE WHEN status='accepted' THEN 'running' ELSE status END
    WHERE id=? AND status IN ${active} AND until_ms<=? AND restart_ms<=? RETURNING *`).get(ticket,now+holdMs,id,now,now)) as unknown as Row|undefined;
  if(!claimed) return;
  const row:Row=claimed;
  const controller=new AbortController();
  const checkpoint=row.checkpoint?JSON.parse(row.checkpoint) as HostCheckpoint:undefined;
  const input=JSON.parse(row.input) as Input;
  let thread:HostThread|undefined, saved=checkpoint, stopping=false, checking=false, stopSentAt=0;
  const deltas:{value:ChatEvent;key?:string}[]=[];
  let flushTimer:ReturnType<typeof setTimeout>|undefined;
  function flush() {
    if(flushTimer) clearTimeout(flushTimer);
    flushTimer=undefined;
    if(!deltas.length) return;
    withShopDb(db=>transaction(db,()=>{
      if(db.prepare("SELECT 1 FROM b1_chat_runs WHERE id=? AND ticket=?").get(id,ticket))
        for(const delta of deltas) append(db,id,delta.value,delta.key);
    }));
    deltas.length=0;
  }
  function event(value:ChatEvent,key?:string) {
    if(value.type==="delta") {
      deltas.push({value,key});
      if(deltas.length>=64) flush();
      else if(!flushTimer) flushTimer=setTimeout(()=>{try {flush();} catch { /* 下一事件将重试写入。 */ }},60);
      return;
    }
    flush();
    withShopDb(db=>transaction(db,()=>{
      const state=db.prepare("SELECT status FROM b1_chat_runs WHERE id=? AND ticket=?").get(id,ticket);
      if(!state) return;
      if(value.type==="error" && state.status==="stopping" && (controller.signal.aborted || value.text==="本次分析已停止。"))
        value={...value,text:"已停止本轮诊断。",code:"user_stopped"};
      const terminal=value.type==="done"?"done":value.type==="clarification"?"waiting":value.type==="error"?(value.code==="user_stopped"?"stopped":"failed"):null;
      append(db,id,value,terminal?"terminal":key);
      if(terminal==="stopped") db.prepare(`UPDATE b1_history_turns SET visible=json_set(visible,'$.error','已停止本轮诊断。')
        WHERE session=? AND lease=?`).run(row.session,row.lease);
      if(terminal) db.prepare("UPDATE b1_chat_runs SET status=?,ticket=NULL,until_ms=0,bytes=NULL WHERE id=? AND ticket=?").run(terminal,id,ticket);
    }));
  }
  async function checkStop() {
    if(checking) return;
    checking=true;
    try {
      const state=withShopDb(db=>db.prepare("SELECT status FROM b1_chat_runs WHERE id=? AND ticket=?").get(id,ticket));
      if(!state || state.status!=="stopping") return;
      stopping=true;
      const native=saved?.native || (thread?.pending?thread.active:"");
      if(native && !native.startsWith("note-") && thread?.upstream) {
        const query=new URLSearchParams({session_id:thread.upstream,chat_id:native});
        let status:string|undefined;
        if(Date.now()-stopSentAt>=15000) {
          const response=await hostRequest("/console/chat/stop?"+query,{},AbortSignal.timeout(5000));
          const data=await response.json();
          if(data.chat?.id!==native || data.chat?.session_id!==thread.upstream) return;
          status=data.chat.status;
          stopSentAt=Date.now();
        } else {
          const response=await hostRequest("/sessions/"+encodeURIComponent(thread.upstream)+"/snapshot?limit=5",undefined,AbortSignal.timeout(5000));
          const data=await response.json();
          if(data.session?.id!==thread.upstream || !Array.isArray(data.chats)) return;
          status=data.chats.find((chat:{id:string;session_id:string})=>chat.id===native && chat.session_id===thread!.upstream)?.status;
        }
        if(status!=="canceled" && status!=="cancelled" && !(!saved && (status==="completed" || status==="failed"))) return;
      } else if(saved?.promptHash && !saved.native) return;
      controller.abort();
    } catch { /* 上游未确认停止，下次心跳继续查询。 */ }
    finally {checking=false;}
  }
  function wake() {void checkStop();}
  workers.set(id,wake);
  const heartbeat = setInterval(
    /** 续租失败时中止当前执行，禁止延迟的心跳复活已到期的工具权限。 */
    (): void => {
      const renewed = withShopDb(
        /** 在门店库中原子核验并续订两层租约，返回本进程是否仍能执行。 */
        (db: DatabaseSync): boolean => transaction(db,
          /** 只有任务票据、会话租约同时有效时才能推进各自的截止时间。 */
          (): boolean => {
            const now = Date.now();
            const hold = db.prepare(`UPDATE b1_chat_runs SET until_ms=? WHERE id=? AND ticket=? AND until_ms>?
              AND EXISTS (SELECT 1 FROM b1_host_sessions WHERE id=? AND lease=? AND until_ms>?)`)
              .run(now + holdMs, id, ticket, now, row.session, row.lease, now);
            if (!hold.changes) return false;
            db.prepare("UPDATE b1_host_sessions SET until_ms=? WHERE id=? AND lease=?")
              .run(now + 16 * 60000, row.session, row.lease);
            return true;
          },
        ),
      );
      if (renewed) wake(); else controller.abort();
    },
    2000,
  );
  heartbeat.unref();
  function retry() {
    withShopDb(db=>db.prepare("UPDATE b1_chat_runs SET ticket=NULL,until_ms=0,restart_ms=? WHERE id=? AND ticket=?").run(Date.now()+2500,id,ticket));
  }
  try {
    // 历史终态比输出事件先提交。重启时补写中间遗漏的终态事件。
    const history=withShopDb(db=>db.prepare(`SELECT s.lease,s.pending,m.status,t.visible FROM b1_host_sessions s
      JOIN b1_history_meta m ON m.session=s.id JOIN b1_history_turns t ON t.session=s.id WHERE s.id=? AND t.lease=?`).get(row.session,row.lease));
    if(history && history.lease!==row.lease) {
      const ex=JSON.parse(String(history.visible)) as HistoryExchange, q=ex.clarification;
      if(q) event({type:"clarification",questionId:q.id,text:ex.answer,questions:q.questions,choices:q.choices??[],descriptions:q.descriptions,multiSelect:q.multiSelect??[],expiresAt:q.expiresAt});
      else if(ex.turnId && !ex.error) event({type:"done",text:ex.answer,turnId:ex.turnId,...(ex.archiveWarning?{archiveWarning:ex.archiveWarning}:{})});
      else {
        const pending=history.pending?JSON.parse(String(history.pending)) as PendingClarification:null;
        const stopped=ex.error==="本次分析已停止。" || ex.error==="已停止本轮诊断。";
        event({type:"error",text:ex.error??"本轮未完成。",...(ex.answer?{partialText:ex.answer}:{}),...(row.status==="stopping" && stopped?{code:"user_stopped"}:{}),
          ...(pending && (!pending.expiresAt || Date.parse(pending.expiresAt)>Date.now())?{retryClarificationId:pending.id}:{})});
      }
      return;
    }
    thread=withShopDb(db=>threadFor(db,row));
    const {shop,group}=runContext(row.owner,row.shop);
    const datasource=group ? groupDatasource(group.bindingKey) : hostDatasource(shop);
    if (!withShopDb(db=>db.prepare("SELECT 1 FROM b1_host_sessions WHERE id=? AND datasource=?").get(row.session,datasource)))
      throw new ShopError(409,"经营数据源已变更，请重新发起分析。");
    const file=row.bytes?new File([new Uint8Array(row.bytes)],row.file_name??"附件",{type:row.file_type??""}):undefined;
    let attemptedAt = row.attempt_ms;
    const hooks: RunHooks = {
      runId:id,requestId:row.request_id,createdAt:row.created_at,thread,event,group,
      /** 将新建的原生会话标识记录到本轮租约。 */
      upstream(upstream: string): void {
        const updated = withShopDb(
          /** 仅更新仍由本次提交占用的会话，返回绑定是否成功。 */
          (db: DatabaseSync): boolean => Boolean(db.prepare("UPDATE b1_host_sessions SET upstream=? WHERE id=? AND lease=?")
            .run(upstream, row.session, row.lease).changes),
        );
        if (!updated) throw new Error("session removed");
      },
      /** 记录请求指纹及已确认的上游任务，保留首次派发时间作为对账截止时间的依据。 */
      checkpoint(value: HostCheckpoint): void {
        if(stopping && !saved) throw new DispatchUncertain();
        const first = attemptedAt ??= Date.now();
        const updated = withShopDb(
          /** 仅允许原执行进程更新检查点，返回是否仍然持有任务。 */
          (db: DatabaseSync): boolean => Boolean(db.prepare(`UPDATE b1_chat_runs SET checkpoint=?,native=?,attempt_ms=?
            WHERE id=? AND ticket=? AND until_ms>?`).run(JSON.stringify(value),value.native??null,first,id,ticket,Date.now()).changes),
        );
        if (!updated) throw new Error("run removed");
        saved=value;
        if(stopping) wake();
      },
    };
    // POST 回执不确定时，只在原租约内按指纹对账。不得为重查而交还票据或重新发送问题。
    for (;;) {
      controller.signal.throwIfAborted();
      if (saved?.promptHash && !saved.native) {
        let found: string | null = null;
        try { found = await findNative(thread, saved.promptHash, datasource); }
        catch { /* 快照暂不可读时沿用同一指纹，在原有时限内重查。 */ }
        if (!found) {
          event({type:"progress",kind:"stage",text:"正在核对已提交的分析请求"},"reconcile");
          if (Date.now() - (attemptedAt ?? now) >= 120000)
            throw new ShopError(503,"暂未能确认原分析请求的执行结果。已保留本轮记录，请核对后再继续。");
          await delay(2500, undefined, { signal: controller.signal });
          continue;
        }
        hooks.checkpoint({ ...saved, native: found });
      }
      await checkStop();
      while(stopping && !saved && !controller.signal.aborted) {
        await delay(500);await checkStop();
      }
      controller.signal.throwIfAborted();
      event({type:"progress",kind:"stage",text:saved?"正在恢复本轮分析进度":"正在准备门店数据与本轮资料"},saved?"recovery":"preparing");
      try {
        const response = await chatWithHost(input, row.owner, shop, controller.signal, file, { ...hooks, resume: saved });
        await response.arrayBuffer();
        break;
      } catch (error) {
        if (!(error instanceof DispatchUncertain && saved?.promptHash && !saved.native)) throw error;
      }
    }
  } catch(error) {
    if(error instanceof DispatchUncertain && !controller.signal.aborted) {retry();return;}
    const message=controller.signal.aborted?"已停止本轮诊断。":error instanceof ShopError?error.message:"本轮经营分析未能完成，请稍后重试。";
    let retryClarificationId:string|undefined;
    if(thread) {
      const ex:HistoryExchange={...(saved?.exchange??{question:input.message,answer:"",progress:[],recordedAt:row.created_at,
        workspaceFileIds:input.workspaceFileIds,attachmentsOnly:input.attachmentsOnly,runId:id,requestId:row.request_id}),error:message};
      const pending=controller.signal.aborted || thread.pending?.expiresAt && Date.parse(thread.pending.expiresAt)<=Date.now()?null:thread.pending;
      retryClarificationId=pending?.id;
      releaseThread(thread,pending,ex,pending?"waiting":"interrupted");
    }
    event({type:"error",text:message,...(retryClarificationId?{retryClarificationId}:{}),...(controller.signal.aborted?{code:"user_stopped"}:{})});
  } finally {clearInterval(heartbeat);if(flushTimer)clearTimeout(flushTimer);workers.delete(id);}
}

export function stopChatRun(owner:string,shop:string,id:string) {
  const result=withShopDb(db=>{schema(db);return transaction(db,()=>{
    owned(db,owner,shop,id);
    db.prepare(`UPDATE b1_chat_runs SET status='stopping' WHERE id=? AND status IN ('accepted','running')`).run(id);
    return view(owned(db,owner,shop,id));
  });});
  workers.get(id)?.();
  schedule(id);
  return result;
}

export async function stopBeforeHistoryDeletion(owner:string,shop:string,session:string) {
  const run=findRun(owner,shop,"session",session);
  if(!run || !["accepted","running","stopping"].includes(run.status)) return;
  stopChatRun(owner,shop,run.runId);
  for(let i=0;i<40;i++) {
    await delay(200);
    const row=findRun(owner,shop,"session",session);
    if(!row || !["accepted","running","stopping"].includes(row.status)) return;
  }
  throw new ShopError(409,"本轮分析正在停止，请稍后再删除会话。");
}

export function runEvents(owner:string,shop:string,id:string,after:number,signal:AbortSignal) {
  if(!Number.isSafeInteger(after) || after<0) throw new ShopError(400,"无效的诊断事件序号。");
  withShopDb(db=>{schema(db);owned(db,owner,shop,id);});
  schedule(id);
  const disconnect=new AbortController(), closed=AbortSignal.any([signal,disconnect.signal]);
  const encoder=new TextEncoder();
  return new Response(new ReadableStream<Uint8Array>({
    async start(out) {
      let cursor=after,heartbeat=Date.now();
      try {
        out.enqueue(encoder.encode(": connected\n\n"));
        while(!closed.aborted) {
          const page=withShopDb(db=>{
            if (!currentRunScope(db,owner)) return {state:null,events:[]};
            const state=db.prepare("SELECT status FROM b1_chat_runs WHERE id=? AND owner=? AND shop=?").get(id,owner,shop);
            const events=db.prepare("SELECT seq,payload FROM b1_chat_run_events WHERE run=? AND seq>? ORDER BY seq LIMIT 128").all(id,cursor);
            return {state,events};
          });
          for(const e of page.events) {
            cursor=Number(e.seq);
            out.enqueue(encoder.encode("id: "+cursor+"\ndata: "+String(e.payload)+"\n\n"));
          }
          if(page.events.length===128) continue;
          if(!page.state || !["accepted","running","stopping"].includes(String(page.state.status))) break;
          if(Date.now()-heartbeat>=10000) {out.enqueue(encoder.encode(": heartbeat\n\n"));heartbeat=Date.now();}
          await delay(250,undefined,{signal:closed});
        }
      } catch(error) {if(!closed.aborted) out.error(error);}
      finally {if(!disconnect.signal.aborted) {try {out.close();} catch { /* stream failed */ }}}
    },
    cancel(){disconnect.abort();},
  }),{headers:{"Content-Type":"text/event-stream; charset=utf-8","Cache-Control":"no-store, no-transform","X-Accel-Buffering":"no"}});
}
