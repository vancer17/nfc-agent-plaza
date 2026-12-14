/** 门店经营诊断会话。原生执行进度、经营者答复和可核对的最终报告分别呈现。 */
"use client";

import { useContext, useEffect, useRef, useState, type MutableRefObject, type ReactNode } from "react";
import { Answer } from "./answer";
import { InputFiles } from "./turn-media";
import { ArrowUpRight, ChartNoAxesCombined, ChevronRight, Database, NotebookPen, Square } from "lucide-react";
import {mapEvidenceForHistory} from "@/domain/b1/map-investigation";
import type {ShopMapPin} from "@/domain/shops";
import {attachmentOnlyPrompt} from "@/domain/b1/workspace";
import type {FieldEvidence} from "@/domain/b1/history";
import type { B1LocationInput, B1Period } from "@/domain/b1/diagnosis";
import { ReplyComposer, clearComposer, type Clarification, type UserInput } from "./chat-composer";
import { AnswerWithReport } from "./report-card";
import {acceptRun,findRun,getSubmission,putSubmission,requestRunStop,submissionKey,watchRun,type ClientRun,type Submission} from "./run-client";
import {SpaceContext,filesLocation,requestUuid,type FileRef} from "./space-context";
import styles from "./chat.module.css";

export interface Exchange {
  runId?:string;
  requestId?:string;
  question:string;
  answer:string;
  progress:string[];
  elapsedMs?:number;
  error?:string;
  clarification?:Clarification;
  responded?:boolean;
  turnId?:string;
  attachmentsOnly?:boolean;
  workspaceFileIds?:string[];
  workspaceFiles?:FileRef[];
  skipped?:boolean;
  fieldEvidence?:FieldEvidence[];
}
export interface Thread { asOf:string; sessionId?:string; turns:Exchange[] }
export interface ConversationProps {
  shopId:string; shopName:string; period:B1Period; asOf:string;
  location:B1LocationInput | null; enabled:boolean; onNewTopic?():void; onSavedMeasures?():void;
  mapPin?:ShopMapPin;shopAddress?:string;onFieldEvidence?:(items:FieldEvidence[])=>void;
  onOpenEvidence?():void;onOpenField?:(item:FieldEvidence)=>void;onOpenStore?():void;onOpenWorkbook?():void;
}
interface Props extends ConversationProps {
  initial:Thread;draftKey:string;connectionRef:MutableRefObject<AbortController|null>;
  mode?:"running"|"expired";navigating:boolean;header:ReactNode;
  onThread:(id:string,title:string,state:"running"|"waiting"|"done"|"interrupted"|"expired")=>void;
  onReload:()=>void;
}
const prompts=["这段时间为什么生意不好？","最近来店的人越来越少了吗？","我这家店的装修和位置怎么样？"];
export function chatStorageKey(shopId:string,period:B1Period){
  return "b1:chat:v1:"+shopId+":"+period;
}
/** 标签页只恢复同店、同周期与同一截止时间的私有会话。 */
export function cachedThread(key:string):Thread | undefined {
  try {
    const value:Thread | null=JSON.parse(sessionStorage.getItem(key)??"null");
    if(value && typeof value.asOf==="string" && typeof value.sessionId==="string" && Array.isArray(value.turns))return value;
  } catch { /* 浏览器禁用标签页存储时仍可继续使用当前会话。 */ }
}
function remember(key:string,thread:Thread){
  try {
    const turns=thread.turns.slice(-20).map(turn=>turn.fieldEvidence ? {...turn,
      fieldEvidence:turn.fieldEvidence.map(item=>item.kind==="map"?mapEvidenceForHistory(item):item)} : turn);
    sessionStorage.setItem(key,JSON.stringify({...thread,turns}));
  }
  catch { /* 当前页面继续保留内存中的完整记录。 */ }
}
function duration(ms?:number) {
  if(ms===undefined)return "";
  const seconds=Math.max(1,Math.round(ms/1000));
  return seconds<60?seconds+" 秒":Math.floor(seconds/60)+" 分 "+(seconds%60)+" 秒";
}
function Process({turn,running,waiting,shopId}:{turn:Exchange;running:boolean;waiting:boolean;shopId:string}){
  const phase=running?(turn.turnId?"正在归档文件":"正在分析"):turn.error==="已停止本轮诊断。"?"已手动停止":turn.error?"分析已中断":waiting?"等待补充资料":"分析过程";
  return <details className={styles.steps} open={running}>
    <summary><ChevronRight size={15} aria-hidden/>{phase}{!running && turn.elapsedMs!==undefined && <span> · {duration(turn.elapsedMs)}</span>}</summary>
    {turn.progress.length>0?<ol>{turn.progress.map((line,i)=><li key={i}>{line}</li>)}</ol>:running && !turn.answer && <p role="status">正在提交问题…</p>}
    {running && !turn.turnId && turn.answer && !turn.clarification && <Answer text={turn.answer} shopId={shopId}/>}
  </details>;
}
export function Conversation({shopId,shopName,period,asOf,location,enabled,onOpenWorkbook,shopAddress,mapPin,onFieldEvidence,
  initial,draftKey,connectionRef,header,mode,navigating,onThread,onReload}:Props) {
  const space=useContext(SpaceContext);
  const key=chatStorageKey(shopId,period);
  const [thread,setThread]=useState<Thread>(initial);
  const [busy,setBusy]=useState(false);
  useEffect(()=>{
    onFieldEvidence?.(thread.turns.flatMap(turn=>turn.fieldEvidence??[]));
  },[thread,onFieldEvidence]);
  const pane=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const hash=window.location.hash.slice(1);
    if(hash.startsWith("b1-turn-"))document.getElementById(hash)?.scrollIntoView?.({block:"start"});
  },[initial]);
  const follow=useRef(true);
  // 较旧的已完成轮次不会因为后来的请求失败而重新成为待答问题。
  const completed=thread.turns.findLast(turn=>!turn.error);
  const pending=completed?.responded ? undefined : completed?.clarification;
  const [expiredId,setExpiredId]=useState<string|null>(null);
  const expired=Boolean(pending && ((mode==="expired" && initial.turns.includes(completed!)) || (expiredId && expiredId===pending.id)));
  const question=expired?undefined:pending;
  const onExpire=useRef<()=>void>(()=>{});
  useEffect(()=>{
    onExpire.current=()=>{
      if(!pending?.id || !thread.sessionId)return;
      setExpiredId(pending.id);
      onThread(thread.sessionId,thread.turns[0]?.question||"经营诊断","expired");
    };
  },[pending,thread,onThread]);
  useEffect(()=>{
    if(!pending?.id || !pending.expiresAt)return;
    const remaining=Date.parse(pending.expiresAt)-Date.now();if(!Number.isFinite(remaining))return;
    const timer=window.setTimeout(()=>onExpire.current(),Math.max(remaining,0));return ()=>window.clearTimeout(timer);
  },[pending]);
  const keyBase="b1:composer:v2:"+shopId+":"+(thread.sessionId||draftKey)+":";
  const composerKey=keyBase+(question?.id||question?.questions.join("|")||"message");
  const base="/api/merchant/shops/"+encodeURIComponent(shopId)+"/diagnosis/chat/runs";
  const localConnection=useRef<AbortController|null>(null);
  const activeRun=useRef<ClientRun|null>(null);
  const [runId,setRunId]=useState("");
  const [connectionNotice,setConnectionNotice]=useState("");
  const [stopping,setStopping]=useState(false);
  const [recoveredLegacy,setRecoveredLegacy]=useState(false);
  const recoveryCallback=useRef<()=>void>(()=>{});
  useEffect(()=>{
    if(follow.current && pane.current)pane.current.scrollTop=pane.current.scrollHeight;
  },[thread]);
  async function execute(input?:UserInput,saved?:Submission,resume?:ClientRun) {
    if(connectionRef.current && !connectionRef.current.signal.aborted)return false;
    const active=new AbortController();
    localConnection.current=active;connectionRef.current=active;activeRun.current=null;
    setBusy(true);setStopping(false);setRunId("");follow.current=true;
    let sessionId=thread.sessionId,admitted=false,finished=false,wasFailure=false;
    const previous=[...thread.turns];
    const scopeKey=submissionKey(shopId,sessionId||draftKey);
    const data=input?{...input,file:undefined,workspaceFiles:undefined,...(!sessionId?filesLocation(shopId,draftKey):{}),
      sessionId,period,asOf,location:input.location??(location&&!location.save&&!input.skip?{label:location.label,latitude:location.latitude,longitude:location.longitude}:undefined)}:undefined;
    const submission=saved??{requestId:resume?.requestId||requestUuid(),payload:JSON.stringify(data??{message:resume?.question,attachmentsOnly:resume?.attachmentsOnly}),
      hasFile:!!input?.file};
    const original=JSON.parse(submission.payload) as UserInput;
    const replyId=original.clarificationId||question?.id;
    const draftToClear=replyId&&sessionId?"b1:composer:v2:"+shopId+":"+sessionId+":"+replyId:composerKey;
    let retryQuestion=false;
    const turn:Exchange={question:original.message||resume?.question||"",answer:"",progress:[],
      requestId:submission.requestId,skipped:original.skip,attachmentsOnly:original.attachmentsOnly??resume?.attachmentsOnly,workspaceFiles:input?.workspaceFiles,workspaceFileIds:original.workspaceFileIds||resume?.workspaceFileIds};
    // eslint-disable-next-line react-hooks/purity -- 仅在用户提交或订阅恢复时执行，以服务端受理时间覆盖。
    let started=Date.now();
    const current=()=>!active.signal.aborted && connectionRef.current===active;
    const snapshot=():Thread=>({asOf,sessionId,turns:[...previous,{...turn,progress:[...turn.progress]}]});
    const show=()=>{if(current())setThread(snapshot());};
    const notice=(v:string)=>{if(current())setConnectionNotice(v);};
    function assign(run:ClientRun) {
      admitted=true;activeRun.current=run;setRunId(run.runId);sessionId=run.sessionId;turn.runId=run.runId;
      if(run.status==="stopping")setStopping(true);
      if(run.createdAt && Number.isFinite(Date.parse(run.createdAt)))started=Date.parse(run.createdAt);
      if(run.workspaceFileIds?.length)turn.workspaceFileIds=run.workspaceFileIds;
      const matching=previous.findIndex(t=>t.runId===run.runId || t.requestId===submission.requestId || (!t.runId && !!run.turnId && t.turnId===run.turnId));
      if(matching>=0)previous.splice(matching,1);
      if(question&&completed){
        const index=previous.indexOf(completed);if(index>=0)previous[index]={...completed,responded:true};
      }
      const bound={...submission,runId:run.runId,sessionId};
      putSubmission(submissionKey(shopId,sessionId),bound);
      if(scopeKey!==submissionKey(shopId,sessionId))putSubmission(scopeKey,null);
      onThread(sessionId,previous[0]?.question||turn.question,"running");
      if(!replyId)clearComposer(draftToClear);
      notice("");show();
    }
    if(!sessionId && draftKey.startsWith("new:") && !resume){
      const url=new URL(window.location.href);
      if(!url.searchParams.has("draft") && !url.searchParams.has("sessionId")){
        url.searchParams.set("draft",draftKey.slice(4));url.searchParams.set("shop",shopId);
        url.searchParams.set("period",period);url.searchParams.set("asOf",asOf);
        window.history.replaceState(window.history.state,"",url);
      }
    }
    putSubmission(scopeKey,submission);
    if(!resume&&!saved)show();
    notice(resume||saved?"正在恢复这轮诊断…":"正在提交问题…");
    try{
      const run=resume??await acceptRun(base,submission,input?.file,active.signal,notice,!!saved);
      if(!current())return false;
      assign(run);
      await watchRun(base,run,active.signal,event=>{
        if(!current())return;
        switch(event.type){
          case "session":
            if(event.workspaceFileIds?.length)turn.workspaceFileIds=event.workspaceFileIds;
            break;
          case "progress":
            if(event.clearDraft)turn.answer="";
            if(event.text && turn.progress.at(-1)!==event.text)turn.progress.push(event.text);
            break;
          case "evidence":turn.fieldEvidence=[...(turn.fieldEvidence??[]),event.evidence];break;
          case "delta":turn.answer+=event.text;break;
          case "answer":turn.answer=event.text;turn.turnId=event.turnId;break;
          case "clarification":
            turn.answer=event.text;
            turn.clarification={id:event.questionId,questions:event.questions?.length?event.questions:[event.text],
              descriptions:event.descriptions,choices:event.choices,multiSelect:event.multiSelect,expiresAt:event.expiresAt};
            finished=true;break;
          case "done":turn.answer=event.text||turn.answer;turn.turnId=event.turnId??turn.turnId;finished=true;break;
          case "error":{
            turn.error=event.text;wasFailure=true;finished=true;
            if(event.retryClarificationId){
              const index=previous.findLastIndex(t=>t.clarification?.id===event.retryClarificationId);
              if(index>=0){previous[index]={...previous[index],responded:false};retryQuestion=true;}
            }
            break;
          }
        }
        show();
      },notice);
      return finished && !wasFailure;
    }catch(error){
      if(!current())return false;
      turn.error=error instanceof Error?error.message:"暂时无法读取诊断，请重试。";
      wasFailure=true;
      return false;
    }finally{
      if(current()){
        turn.elapsedMs=Math.max(0,Date.now()-started);
        if(finished && !retryQuestion && replyId)clearComposer(draftToClear);
        if(finished || !admitted){
          putSubmission(scopeKey,null);
          if(sessionId)putSubmission(submissionKey(shopId,sessionId),null);
        }
        remember(key,snapshot());show();connectionRef.current=null;localConnection.current=null;activeRun.current=null;
        setBusy(false);setRunId("");setStopping(false);setConnectionNotice("");
        if(sessionId)onThread(sessionId,previous[0]?.question||turn.question,
          wasFailure?(retryQuestion || (question&&!admitted)?"waiting":"interrupted"):turn.clarification?"waiting":"done");
      }
    }
  }
  async function send(input:UserInput):Promise<boolean>{
    if(!input.message.trim() || navigating || !enabled)return false;
    return execute(input);
  }
  async function stop(){
    const run=activeRun.current;
    if(!run || stopping)return;
    setStopping(true);
    try {await requestRunStop(base,run.runId);}
    catch(error){
      if(activeRun.current?.runId===run.runId){
        setStopping(false);setConnectionNotice(error instanceof Error?error.message:"停止请求未确认，请重试。");
      }
    }
  }
  const modeAtMount=useRef(mode);
  useEffect(()=>{
    recoveryCallback.current=()=>{
      if(!enabled || localConnection.current || connectionRef.current)return;
      const saved=getSubmission(submissionKey(shopId,initial.sessionId||draftKey));
      if(saved){void execute(undefined,saved);return;}
      if(modeAtMount.current!=="running"||!initial.sessionId)return;
      const discovery=new AbortController();
      localConnection.current=discovery;connectionRef.current=discovery;
      findRun(base,"sessionId",initial.sessionId,discovery.signal).then(run=>{
        if(discovery.signal.aborted || connectionRef.current!==discovery)return;
        localConnection.current=null;connectionRef.current=null;
        if(run)void execute(undefined,undefined,run);
        else setRecoveredLegacy(true);
      }).catch(()=>{
        if(!discovery.signal.aborted&&connectionRef.current===discovery){
          localConnection.current=null;connectionRef.current=null;setRecoveredLegacy(true);
        }
      });
    };
  });
  useEffect(()=>{
    let live=true;
    queueMicrotask(()=>{if(live)recoveryCallback.current();});
    return ()=>{
      live=false;
      const own=localConnection.current;
      own?.abort();
      if(connectionRef.current===own)connectionRef.current=null;
      localConnection.current=null;
    };
  },[connectionRef]);

  return <section className={styles.card} aria-label="经营诊断对话">
    {header}
    {!thread.turns.length?<div className={styles.welcome}>
      <h2>想了解{shopName}的哪些经营变化？</h2>
      <p>{enabled?"可以直接提问，也可以拍下门店现场、调查周边或附上经营表。":"这家门店暂未开通对话诊断。可在资料空间保存文件，或单独分析一张报表。"}</p>
      {enabled && <div className={styles.prompts}>{prompts.map(prompt=><button key={prompt} type="button" onClick={()=>void send({message:prompt})}>{prompt}<ArrowUpRight size={14} aria-hidden/></button>)}</div>}
    </div>:<div className={styles.transcript} ref={pane} aria-label="对话记录" tabIndex={0}
      onScroll={e=>{const node=e.currentTarget;follow.current=node.scrollHeight-node.scrollTop-node.clientHeight<48;}}>
      {thread.turns.map((turn,i)=>{
        const running=busy && i===thread.turns.length-1;
        const hasFiles=Boolean(turn.workspaceFileIds?.length || turn.fieldEvidence?.some(item=>item.kind==="photo"));
        const showQuestion=turn.question && !(hasFiles && turn.question===attachmentOnlyPrompt && turn.attachmentsOnly!==false);
        return <article className={styles.exchange} key={i} id={turn.turnId?"b1-turn-"+turn.turnId:undefined}>
          {(hasFiles || showQuestion) && <div className={styles.userMessage} aria-label="店主消息">
            <span className={styles.srOnly}>你：</span>
            {hasFiles&&<InputFiles shopId={shopId} location={filesLocation(shopId,draftKey,thread.sessionId)} ids={turn.workspaceFileIds} files={turn.workspaceFiles} active={running} fieldEvidence={turn.fieldEvidence}/>}
            {showQuestion&&<div className={styles.user}>{turn.question}</div>}
          </div>}
          <div className={styles.reply}><div className={styles.author}><ChartNoAxesCombined size={15} aria-hidden/>经营分析助手</div>
            {(running || turn.progress.length>0 || turn.elapsedMs!==undefined) && <Process turn={turn} running={running} waiting={Boolean(question && turn===completed)} shopId={shopId}/>}
            {turn.clarification?<div className={styles.pending}><strong>{turn.answer}</strong>
              {turn.clarification.questions.map((q,j)=><div key={j}>{q!==turn.answer && <p>{q}</p>}{turn.clarification?.descriptions?.[j] && <p>{turn.clarification.descriptions[j]}</p>}</div>)}</div>
              :(!running || turn.turnId) && turn.answer && <AnswerWithReport enableReport={!turn.error && !running && Boolean(turn.turnId && !turn.turnId.startsWith("note-"))} archiving={running} text={turn.answer} shopId={shopId} sessionId={thread.sessionId} turnId={turn.turnId} legacy={!running && !turn.error && !turn.turnId && !!thread.sessionId}
                skipped={turn.skipped && !turn.error}/>}
            {space&&thread.sessionId&&!running&&!turn.error&&(turn.turnId||turn.fieldEvidence?.length)&&<div className={styles.sourceActions}>
              <button className={styles.evidenceLink} type="button" onClick={()=>space.open({mode:"sources",sessionId:thread.sessionId,turnId:turn.turnId,fieldEvidence:turn.fieldEvidence})}><Database size={13}/>查看本次依据</button>
              {turn.turnId&&showQuestion&&<button className={styles.evidenceLink} type="button" onClick={()=>space.open({mode:"note",sessionId:thread.sessionId,turnId:turn.turnId,question:turn.question})}><NotebookPen size={13}/>将店主消息存为笔记</button>}
            </div>}
            {turn.error && <p className={styles.error} role="alert">{turn.error}</p>}
          </div></article>;
      })}
    </div>}
    {expired && <p className={styles.statusNote}>上次补数已超时，可重新发送经营问题。</p>}
    {connectionNotice&&<p className={styles.statusNote} role="status">{connectionNotice}</p>}
    {recoveredLegacy && mode==="running"&&!busy && <p className={styles.statusNote}>此会话正在另一个页面分析。<button type="button" onClick={onReload}>刷新进度</button></p>}
    {!enabled && onOpenWorkbook && <div className={styles.runningBar}><button type="button" onClick={onOpenWorkbook}>仅分析这张表</button></div>}
    {enabled && (busy || mode!=="running") && (busy?<div className={styles.runningBar}><button type="button" disabled={!runId || stopping} onClick={()=>void stop()}><Square size={14} aria-hidden/>{stopping?"正在停止诊断…":"停止诊断"}</button></div>:
      <ReplyComposer key={composerKey} storageKey={composerKey} question={question} hasThread={Boolean(thread.turns.length)} getLocation={()=>filesLocation(shopId,draftKey,thread.sessionId)} shopId={shopId} shopName={shopName} mapPin={mapPin}
        locationQuestion={!!question && (/位置|地图|门店入口|参照点|地标|地址/.test(question.questions.join(" ")+(completed?.answer??"")) || !!completed?.fieldEvidence?.some(e=>e.kind==="map" && e.status==="needs_input"))}
        address={shopAddress||location?.label} onSend={send}/>)}
  </section>;
}
