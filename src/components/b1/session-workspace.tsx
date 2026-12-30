/** 经营诊断的会话切换和地址恢复，保持门店范围与工作台导航一致。 */
"use client";

import { useCallback, useContext, useEffect, useRef, useState, type ReactElement } from "react";
import { SquarePen, FolderOpen } from "lucide-react";
import { clarificationSchema, reportSchema, sourceSchema } from "@/domain/b1/chat";
import { noteProposalSchema } from "@/domain/b1/operating-note";
import { supplementSchema } from "@/domain/b1/supplement";
import { historyTitle, titleBatchLimit, type HistoryDetail, type HistoryItem } from "@/domain/b1/history";
import type { B1Period } from "@/domain/b1/evidence";
import { getSubmission, retireExperimentalRuns, submissionKey } from "./run-client";
import { watchChatCopy } from "./chat-copy";
import { Conversation, type ConversationProps, type Thread } from "./conversation";
import { HistoryButton, SessionNavigation, type HistoryAction } from "./session-navigation";
import { WorkbookResult } from "./workbook-result";
import {SpaceContext,fileDraftKey,hasRetainedDraft,useFileDraft} from "./space-context";
import {chatEndpoint,chatRequest,diagnosisStorage,writeDiagnosisScope} from "./diagnosis-scope";
import styles from "./chat.module.css";

type Props = ConversationProps & {
  onSelectWindow?:(period:B1Period,asOf:string)=>void;
  onActiveSessionChange?:(id:string|undefined)=>void;
}
interface Selection {
  key:number;
  draft?:string;
  period:B1Period;
  asOf:string;
  thread:Thread;
  detail?:HistoryDetail;
  id?:string;
}
const changedScope="可查看的门店已变更，请刷新页面。";
/** 恢复历史时与实时事件共用依据契约，避免给无效版本和文件生成入口。 */
const sourcesSchema = sourceSchema.array();
/** 提案只能从服务端登记的完整确认卡恢复。 */
const proposalsSchema = noteProposalSchema.array();
function latestKey(shop:string){return "b1:last-session:v2:"+shop;}
function readLast(shop:string) {
  try {return sessionStorage.getItem(latestKey(shop));}catch{return null;}
}
function storeLast(shop:string,value:string){
  try{sessionStorage.setItem(latestKey(shop),value);}catch{/* URL 仍提供恢复入口。 */}
}
type DraftWindow = {draft:string;period:B1Period;asOf:string};
function draftWindowKey(storage:string){return "b1:last-draft:v1:"+storage;}
/** 恢复未发送草稿和待对账请求，不使用旧协议中可重发的问题载荷。 */
function readDraftWindow(storage:string): DraftWindow | undefined {
  try{
    const saved=JSON.parse(sessionStorage.getItem(draftWindowKey(storage))||"null") as DraftWindow|null;
    if(saved && /^[a-z0-9-]{1,80}$/.test(saved.draft) && (saved.period==="week"||saved.period==="lastWeek") &&
      Number.isFinite(Date.parse(saved.asOf))){
      // 空草稿每次回到页面时取最新统计时刻，只有未发出的内容或请求需要恢复旧窗口。
      const prefix=storage+":new:"+saved.draft;
      const key="b1:composer:v2:"+prefix+":message";
      const scope = "new:" + saved.draft;
      if(sessionStorage.getItem(key) || sessionStorage.getItem(key+":uploads") || hasRetainedDraft(storage, scope) ||
        getSubmission(submissionKey(storage,scope)))return saved;
    }
  }catch{/* 无法读取历史草稿时创建新诊断。 */}
}
function newDraftId(){
  return Array.from(crypto.getRandomValues(new Uint32Array(3)),n=>n.toString(36)).join("-");
}
/** 将门店、周期和会话写入地址，按用户操作决定新建或替换历史记录。 */
function updateAddress(storage:string,shopId:string|undefined,period:B1Period,asOf:string,id:string|undefined,push:boolean,draft?:string,remember=true): void {
  const url=new URL(window.location.href);
  writeDiagnosisScope(url,shopId);url.searchParams.set("period",period);url.searchParams.set("asOf",asOf);
  if(draft&&!id)url.searchParams.set("draft",draft);else url.searchParams.delete("draft");
  if(push)url.hash="";
  if(id)url.searchParams.set("sessionId",id);else url.searchParams.delete("sessionId");
  // 交给 App Router 同步新的查询参数，避免拷贝其内部历史标记后侧栏仍沿用旧范围。
  if (url.href !== window.location.href) window.history[push ? "pushState" : "replaceState"](null, "", url);
  if(remember){
    storeLast(storage,id||"new");
    try{
      if(draft&&!id)sessionStorage.setItem(draftWindowKey(storage),JSON.stringify({draft,period,asOf}));
      else sessionStorage.removeItem(draftWindowKey(storage));
    }catch{/* 地址内仍包含本次草稿和统计周期。 */}
  }
}
function historyEntry(item:HistoryItem,all:HistoryItem[]){
  return [item,...all.filter(row=>row.id!==item.id)].sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
}

/** 获取当前门店范围的会话目录，刷新标题不需要下载对话内容。 */
async function readDirectory(url: string, signal?: AbortSignal): Promise<HistoryItem[]> {
  const response = await fetch(url, { cache: "no-store", signal });
  if (!response.ok) throw new Error(response.status === 409 ? changedScope : undefined);
  const { sessions } = await response.json() as { sessions: HistoryItem[] };
  if (!Array.isArray(sessions)) throw new Error();
  return sessions;
}

/** 按门店和窗口管理获准的会话、资料入口和未完成的请求。 */
export function DiagnosisChat(props:Props):ReactElement {
  const {shopId,period,asOf,onActiveSessionChange,onSelectWindow,onNewTopic}=props;
  const space=useContext(SpaceContext);
  const storage=diagnosisStorage(props);
  const url=chatEndpoint(props,"history");
  const [items,setItems]=useState<HistoryItem[]>([]);
  const [archiveView,setArchiveView]=useState(false);
  const archiveRef=useRef(false);
  const deletedIds=useRef(new Set<string>());
  const latestManagement=useRef(new Map<string,HistoryItem>());
  const historyChannel=useRef<BroadcastChannel|null>(null);
  const [listError,setListError]=useState("");
  const [listing,setListing]=useState(true);
  const [initializing,setInitializing]=useState(true);
  const [loading,setLoading]=useState(false);
  const [error,setError]=useState("");
  const [selected,setSelected]=useState<Selection>({key:0,draft:"initial-"+period+"-"+Date.parse(asOf).toString(36),period,asOf,thread:{asOf,turns:[]}});
  const draftKey = "new:" + (selected.draft || selected.period + ":" + selected.asOf);
  const fileDraft = useFileDraft(shopId, draftKey, selected.id);
  const [unavailable,setUnavailable]=useState(false);
  const alive=useRef(true);
  const version=useRef(0);
  const listVersion=useRef(0);
  const detailRequest=useRef<AbortController|null>(null);
  const connection=useRef<AbortController|null>(null);
  const selectedRef=useRef(selected);
  const callbacks=useRef({onSelectWindow,onActiveSessionChange,onNewTopic});
  useEffect(()=>{callbacks.current={onSelectWindow,onActiveSessionChange,onNewTopic};},[onSelectWindow,onActiveSessionChange,onNewTopic]);
  const choose=useCallback((next:Selection,push:boolean,initial=false)=>{
    selectedRef.current=next;setSelected(next);setUnavailable(false);setError("");setLoading(false);setInitializing(false);
    if(!initial)callbacks.current.onActiveSessionChange?.(next.id);
    callbacks.current.onSelectWindow?.(next.period,next.asOf);
    updateAddress(storage,shopId,next.period,next.asOf,next.id,push,next.draft);
  },[storage,shopId]);
  const refreshList=useCallback(async()=>{
    const current=selectedRef.current;
    const includeArchive=archiveRef.current || Boolean(current.detail?.archivedAt || (current.id&&latestManagement.current.get(current.id)?.archivedAt));
    const generation=++listVersion.current;setListing(true);
    try{
      /** 已从本地删除的会话不再从迟到的目录响应中恢复。 */
      async function read(archived: boolean): Promise<HistoryItem[]> {
        const sessions = await readDirectory(archived ? chatRequest(url, { archived: "true" }) : url);
        return sessions.filter(
          /** 同一标签页的删除通知优先。 */
          (row: HistoryItem): boolean => !deletedIds.current.has(row.id),
        );
      }
      const [active,archive]=await Promise.all([read(false),includeArchive?read(true):Promise.resolve([])]);
      if(alive.current && generation===listVersion.current){
        setItems(old=>{
          const activeIds=new Set(active.map(row=>row.id));
          const archived=includeArchive?archive:old.filter(row=>row.archivedAt&&!deletedIds.current.has(row.id));
          return [...active,...archived.filter(row=>!activeIds.has(row.id))];
        });
        setListError("");
      }
      return active;
    }catch(error){
      if(alive.current && generation===listVersion.current)setListError(
        error instanceof Error && error.message===changedScope?changedScope:"暂时无法读取历史会话。");
      return [];
    }finally{if(alive.current && generation===listVersion.current)setListing(false);}
  },[url]);
  const pendingIds = items.filter(
    /** 仅刷新正在生成标题的会话。 */
    (item: HistoryItem): boolean => Boolean(item.titlePending),
  ).map(
    /** 同一批标题不会因发新消息、置顶或切换会话重置等待时限。 */
    (item: HistoryItem): string => item.id,
  ).sort().join(",");
  useEffect(
    /** 按范围合并检查标题，仅改目录与顶栏的名称，不移动列表或重载正文和草稿。 */
    (): (() => void) | undefined => {
      if (!pendingIds) return;
      const ids = pendingIds.split(",");
      return watchChatCopy(
        /** 用户改名、删除或会话状态刷新后丢弃在途的旧版本。 */
        async (signal: AbortSignal): Promise<boolean> => {
          const generation = listVersion.current;
          const ready = new Map<string, string>();
          let pending = false;
          for (let start = 0; start < ids.length; start += titleBatchLimit) {
            const titles = ids.slice(start, start + titleBatchLimit).join(",");
            const sessions = await readDirectory(chatRequest(url, { titles }), signal);
            if (signal.aborted || generation !== listVersion.current) return true;
            for (const item of sessions) {
              if (item.titlePending) pending = true;
              else if (item.title) ready.set(item.id, item.title);
            }
          }
          if (ready.size) setItems(
            /** 只处理仍在等待的条目，新名称与既有消息互不覆盖。 */
            (rows: HistoryItem[]): HistoryItem[] => rows.map(
              /** 先完成的手动改名不再处于等待状态。 */
              (row: HistoryItem): HistoryItem => {
                const title = row.titlePending && ready.get(row.id);
                return title ? { ...row, title, titlePending: false } : row;
              },
            ),
          );
          return pending;
        }, false,
      );
    }, [pendingIds, url],
  );
  const switchArchive=useCallback((value:boolean)=>{
    archiveRef.current=value;setArchiveView(value);void refreshList();
  },[refreshList]);
  const select=useCallback(
    /** 只恢复与当前选择相同的业务会话，读取失败时保留原有页面和订阅。 */
    async(targetId:string,push:boolean=true,initial:boolean=false):Promise<void>=>{
    const wasGenerating=Boolean(connection.current&&!connection.current.signal.aborted);
    const seq=++version.current;detailRequest.current?.abort();
    const controller=new AbortController();detailRequest.current=controller;
    setLoading(true);setError("");
    const previousManagement=latestManagement.current.get(targetId);
    try{
      const res=await fetch(chatRequest(url,{sessionId:targetId}),{cache:"no-store",signal:controller.signal});
      // 仅隐式恢复时放弃已失效的最近会话。显式地址错误仍展示，网络故障保留恢复机会。
      if (initial && (res.status === 404 || res.status === 400) && !new URL(window.location.href).searchParams.has("sessionId") &&
          alive.current && version.current === seq && !controller.signal.aborted) {
        const { period, asOf } = selectedRef.current;
        choose({ key: seq, draft: newDraftId(), period, asOf, thread: { asOf, turns: [] } }, false, true);
        return;
      }
      if(!res.ok)throw new Error(res.status===409?changedScope:res.status===404?"这条会话不存在，或不属于当前门店范围。":"未能读取这条会话，请重试。");
      let detail=(await res.json() as {session:HistoryDetail}).session;
      if(!detail?.id || detail.id !== targetId || !Array.isArray(detail.turns))throw new Error("这条会话暂时无法读取。");
      for (const turn of detail.turns) {
        if ((turn.noteProposals !== undefined && !proposalsSchema.safeParse(turn.noteProposals).success) ||
            (turn.supplement !== undefined && !supplementSchema.safeParse(turn.supplement).success) ||
            (turn.report != null && !reportSchema.safeParse(turn.report).success)) {
          throw new Error("这条会话的操作回执不完整，请刷新后重试。");
        }
        if (turn.sources !== undefined && !sourcesSchema.safeParse(turn.sources).success) {
          throw new Error("这条会话的依据不完整，请刷新后重试。");
        }
        if (turn.clarification && !clarificationSchema.safeParse(turn.clarification).success) {
          throw new Error("这条会话的追问信息不完整，请刷新后重试。");
        }
      }
      if(!alive.current || version.current!==seq)return;
      if(deletedIds.current.has(detail.id))throw new Error("这条会话已删除。");
      const updated=latestManagement.current.get(detail.id);
      if(updated && updated!==previousManagement)detail={...detail,...updated};
      if(archiveRef.current!==Boolean(detail.archivedAt))switchArchive(Boolean(detail.archivedAt));
      const turns=detail.turns;
      setItems(old=>historyEntry(detail,old));
      choose({key:seq,id:detail.id,period:detail.period,asOf:detail.asOf,
        thread:{sessionId:detail.id,asOf:detail.asOf,turns},detail},push,initial);
    }catch(err){
      if(alive.current && version.current===seq && !controller.signal.aborted){
        setError(err instanceof Error?err.message:"暂时无法读取这条会话。");
        if(initial){setUnavailable(true);setInitializing(false);}
      }
    }finally{if(alive.current&&seq===version.current){setLoading(false);if(wasGenerating)void refreshList();}}
  },[choose,refreshList,url,switchArchive]);
  const start=useCallback((nextPeriod:B1Period,nextAsOf:string,push=true,draft=newDraftId(),initial=false)=>{
    if(archiveRef.current)switchArchive(false);
    detailRequest.current?.abort();const seq=++version.current;
    callbacks.current.onNewTopic?.();
    choose({key:seq,draft,period:nextPeriod,asOf:nextAsOf,thread:{asOf:nextAsOf,turns:[]}},push,initial);
  },[choose,switchArchive]);
  // 旧链接、历史和草稿各自恢复原窗口，只有新建诊断才从当前时间开始。
  const newCurrent=useCallback((push=true)=>start("week",new Date().toISOString(),push),[start]);
  useEffect(
    /** 首次载入与前进后退都重新通过授权的历史接口恢复会话。 */
    (): (() => void) => {
    alive.current=true;
    const initial=selectedRef.current,seq=version.current;
    let ended=false;
    const entries=Promise.resolve().then(()=>ended?[]:refreshList());
    const params=new URL(window.location.href).searchParams;
    const explicit=params.get("sessionId");
    retireExperimentalRuns(storage);
    const last=readLast(storage);
    // 旧链接按原窗口恢复，不自动套用上一次对话的日期。
    const directPanel=window.location.hash.startsWith("#b1-");
    const restoreRecent=!directPanel&&!params.has("period")&&!params.has("asOf");
    const candidate=explicit || (restoreRecent && last!=="new"?last:null);
    const saved=!explicit && restoreRecent && last==="new"?readDraftWindow(storage):undefined;
    const blankDraft=params.get("draft");
    if(!explicit && blankDraft && /^[a-z0-9-]{1,80}$/.test(blankDraft)){
      void Promise.resolve().then(()=>{if(!ended)start(initial.period,initial.asOf,false,blankDraft,true);});
    }else if(saved){
      void Promise.resolve().then(()=>{if(!ended)start(saved.period,saved.asOf,false,saved.draft,true);});
    }else if(candidate)void Promise.resolve().then(()=>{if(!ended)void select(candidate,false,true);});
    else void entries.then(rows=>{
      if(ended || seq!==version.current || connection.current)return;
      if(!last&&restoreRecent&&rows.length)void select(rows[0].id,false,true);
      else {updateAddress(storage,shopId,initial.period,initial.asOf,undefined,false,initial.draft,!directPanel);setInitializing(false);}
    });
    const pop=()=>{
      const address=new URL(window.location.href);
      if(shopId?address.searchParams.get("shop")!==shopId:address.searchParams.get("scope")!=="all")return;
      const id=address.searchParams.get("sessionId"), current=selectedRef.current;
      const draft=address.searchParams.get("draft")||undefined;
      if(id ? id===current.id : !current.id&&draft===current.draft)return;
      if(id)void select(id,false);
      else start(address.searchParams.get("period")==="lastWeek"?"lastWeek":"week",address.searchParams.get("asOf")||initial.asOf,false,draft);
    };
    window.addEventListener("popstate",pop);
    return ()=>{ended=true;alive.current=false;detailRequest.current?.abort();window.removeEventListener("popstate",pop);};
  },[shopId,storage,refreshList,select,start]);

  const removeLocal=useCallback(
    /** 会话删除后同时清除页面订阅、草稿和恢复编号。 */
    (id:string):void=>{
    deletedIds.current.add(id);latestManagement.current.delete(id);
    ++listVersion.current;setListing(false);
    if(selectedRef.current.id===id){
      connection.current?.abort();connection.current=null;
      newCurrent(false);
    }
    setItems(rows=>rows.filter(row=>row.id!==id));
    // 标签页只保留本地草稿、附件和运行编号，历史正文由服务端管理。
    try{
      const prefix="b1:composer:v2:"+storage+":"+id+":";
      sessionStorage.removeItem(fileDraftKey(storage, id));
      for(let index=sessionStorage.length-1;index>=0;index--){
        const key=sessionStorage.key(index);
        if(key===submissionKey(storage,id) || key?.startsWith(prefix))sessionStorage.removeItem(key);
      }
      if(readLast(storage)===id)storeLast(storage,"new");
    }catch{/* 禁用标签页存储时只需更新当前页面。 */}
  },[storage,newCurrent]);

  const applyItem=useCallback((item:HistoryItem)=>{
    if(deletedIds.current.has(item.id))return;
    latestManagement.current.set(item.id,item);++listVersion.current;setListing(false);
    setItems(rows=>historyEntry(item,rows));
    const current=selectedRef.current;
    if(current.id===item.id && current.detail){
      const next={...current,detail:{...current.detail,title:item.title,archivedAt:item.archivedAt,pinnedAt:item.pinnedAt}};
      selectedRef.current=next;setSelected(next);
    }
  },[]);

  async function manage(item:HistoryItem,action:HistoryAction,title?:string){
    const removing=action==="delete";
    const res=await fetch(removing?chatRequest(url,{sessionId:item.id}):url,removing?
      {method:"DELETE",cache:"no-store"}:
      {method:"PATCH",cache:"no-store",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:item.id,action,title})});
    if(!alive.current)return;
    if(!res.ok){
      if(res.status===404){
        removeLocal(item.id);
        throw new Error("这条会话已不可用。");
      }
      const body=await res.json().catch(()=>({})) as {error?:string};
      throw new Error(body.error||"操作未成功，请重试。");
    }
    if(removing){
      removeLocal(item.id);historyChannel.current?.postMessage({removed:item.id});
    }else{
      const body=await res.json() as {session:HistoryItem};
      if(body.session?.id!==item.id)throw new Error("未能读取更新后的会话。");
      applyItem(body.session);historyChannel.current?.postMessage({updated:item.id});
    }
  }
  useEffect(()=>{
    if(typeof window.BroadcastChannel!=="function")return;
    const channel=new BroadcastChannel("b1:history:"+storage);historyChannel.current=channel;
    channel.onmessage=({data})=>{
      if(typeof data?.removed==="string")removeLocal(data.removed);
      if(typeof data?.updated==="string"){
        // 其他标签页只播报 ID；会话名称和归属仍取自已授权的接口。
        if(data.updated===selectedRef.current.id){
          const id=data.updated;
          void fetch(chatRequest(url,{sessionId:id}),{cache:"no-store"}).then(async res=>{
            if(!alive.current)return;
            if(res.status===404){removeLocal(id);return;}
            if(res.ok){const {session}=await res.json() as {session:HistoryDetail};if(session.id===id)applyItem(session);}
          }).catch(()=>{});
        }
        void refreshList();
      }
    };
    return ()=>{channel.close();historyChannel.current=null;};
  },[storage,refreshList,removeLocal,applyItem,url]);

  function changed(key:number,id:string,title:string,status:"running"|"waiting"|"done"|"interrupted"|"expired"){
    if(!alive.current || selectedRef.current.key!==key || deletedIds.current.has(id))return;
    const current=selectedRef.current;
    if(current.id!==id){
      ++version.current;
      const next={...current,id};selectedRef.current=next;setSelected(next);
      updateAddress(storage,shopId,current.period,current.asOf,id,false);
    }
    if(current.id===id && current.detail && current.detail.status!==status){
      const next={...current,detail:{...current.detail,status}};
      selectedRef.current=next;setSelected(next);
    }
    // 发送开始及终态立即更新本页目录；以服务端结果核对最终记录与时间。
    ++listVersion.current;setListing(false);
    setItems(rows=>{
      const existing=rows.find(row=>row.id===id)??current.detail;
      return historyEntry({...existing,id,title:existing?.title||historyTitle(title),
        kind:"diagnosis",status,period:current.period,asOf:current.asOf,updatedAt:new Date().toISOString()},rows);
    });
    if(status!=="running")void refreshList();
  }
  const record=selected.detail;
  const currentItem=items.find(item=>item.id===selected.id)||record;
  const title=currentItem?.title;
  /** 资料目录包含当前输入框的暂存件，打开目录不提交问题。 */
  function openLibrary(): void {
    space?.open({ mode: "browse", ...fileDraft.getLocation() });
  }
  const library = !initializing && shopId && space ? openLibrary : undefined;
  return <SessionNavigation allShops={!shopId} items={items} active={selected.id} loading={listing} error={listError}
    onLibrary={library}
    archived={archiveView} onArchiveView={switchArchive} onManage={manage}
    onSelect={id=>{if(id!==selected.id || error)void select(id);}} onNew={()=>newCurrent()} onRetry={()=>void refreshList()}>
    {/** 从会话导航接收开关和展开状态，渲染当前会话及其独立的资料草稿。 */
    (toggle: () => void, visible: boolean, narrow: boolean): ReactElement => {
      const header=<header className={styles.header}>
        {(!visible || narrow) && <HistoryButton onClick={toggle} expanded={visible} narrow={narrow}/>}
        <div className={styles.chatTitle}><strong>{title || "新对话"}{currentItem?.archivedAt && " · 已归档"}</strong></div>
        {(!visible || narrow) && library && <button type="button" className={styles.headerTool}
          aria-label="资料空间" title="资料空间" aria-haspopup="dialog" onClick={library}>
          <FolderOpen size={19}/>{!narrow && <span>资料空间</span>}</button>}
        {!initializing && !unavailable && <button type="button" className={styles.headerTool}
          aria-label={visible && !narrow ? "开始新对话" : "新建诊断"} title="新建诊断" onClick={
            /** 在新窗口开始会话，原会话草稿保留。 */
            (): void => newCurrent()
          }><SquarePen size={20}/></button>}
      </header>;
      if(initializing||unavailable)return <section className={styles.card} aria-label="经营诊断">{header}
        <div className={styles.statusNote}>{initializing||loading?<p role="status">正在加载…</p>:<><p role="alert">{error}</p>
          <button onClick={()=>newCurrent()}>新建诊断</button></>}</div></section>;
      if(shopId&&record?.kind==="workbook"&&record.workbook)return <section className={styles.card} aria-label="报表分析结果">
        {header}<div className={styles.transcript}><article className={styles.exchange}><div className={styles.user}>{record.workbook.question}</div>
        {error&&<p role="alert">{error}</p>}
        <WorkbookResult fileName={record.workbook.fileName} report={record.workbook.report}/></article></div></section>;
      return <Conversation key={selected.key} {...props} period={selected.period} asOf={selected.asOf} initial={selected.thread}
        draftKey={draftKey} fileDraft={fileDraft} connectionRef={connection}
        mode={record?.status==="running"||record?.status==="expired"?record.status:undefined}
        onReload={()=>{if(selected.id)void select(selected.id,false);}}
        navigating={loading}
        header={<>{header}{loading&&<p className={styles.statusNote} role="status">正在打开会话…</p>}{(error || record?.notice)&&<p className={styles.statusNote} role="status">{error||record?.notice}</p>}</>}
        onThread={(id,label,state)=>changed(selected.key,id,label,state)}/>;
    }}
  </SessionNavigation>;
}
