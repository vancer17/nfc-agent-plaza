/** 门店经营诊断会话。只读执行进度、经营者答复和可核对的最终报告分别呈现。 */
"use client";

import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type MutableRefObject, type ReactElement, type ReactNode, type UIEvent } from "react";
import { diagnosisTimeZone, diagnosisWindows, formatDiagnosisTimestamp, formatDiagnosisWindow } from "@/domain/b1/evidence";
import { ActionMenu } from "./materials-menu";
import { StarterQuestions } from "./starter-questions";
import { Answer } from "./answer";
import { InputFiles } from "./turn-media";
import { TurnSources } from "./turn-sources";
import { useTurnPage } from "./turn-page";
import { ArrowDown, ChevronRight, Copy, Database, Ellipsis, NotebookPen, Plus, Square, Terminal } from "lucide-react";
import { mergeChatSources, type B1Processor, type ChatEvent, type ChatSource, type ClientRun } from "@/domain/b1/chat";
import type { WorkspaceItem } from "@/domain/b1/workspace";
import type { NoteProposal } from "@/domain/b1/operating-note";
import type {ShopMapPin} from "@/domain/shops";
import type {HistoryExchange,ProgressEntry} from "@/domain/b1/history";
import type { B1LocationInput, B1Period } from "@/domain/b1/diagnosis";
import { InactiveComposer, ReplyComposer, bindComposer, clearComposer, type UserInput } from "./chat-composer";
import { AnalysisCards, ReportCard } from "./report-card";
import { OperatingNoteCard } from "./operating-note";
import { SupplementCard } from "./composer-extras";
import {acceptRun,findRun,getSubmission,PendingReceipt,putSubmission,requestRunStop,submissionKey,watchRun,type Submission} from "./run-client";
import {SpaceContext,toFileRef,requestUuid,type FileDraft,type FileRef} from "./space-context";
import {chatEndpoint,diagnosisStorage,writeDiagnosisScope,type DiagnosisScope} from "./diagnosis-scope";
import styles from "./chat.module.css";

/** 与历史共用同一轮次，补充当前页面已知的附件预览。 */
interface Exchange extends HistoryExchange {
  workspaceFiles?: FileRef[];
  draftId?: string;
}
/** 当前经营窗口下已获授权的会话。 */
export interface Thread { asOf:string; sessionId?:string; turns:Exchange[] }
/** 当前会话的门店范围与业务窗口，所有外部操作由工作台提供。 */
export type ConversationProps = DiagnosisScope & {
  processor?: B1Processor;
  shopName:string; period:B1Period; asOf:string;
  location:B1LocationInput | null; enabled:boolean; onNewTopic?():void;
  mapPin?:ShopMapPin;shopAddress?:string;
}
type Props = ConversationProps & {
  fileDraft: FileDraft;
  initial:Thread;draftKey:string;connectionRef:MutableRefObject<AbortController|null>;
  mode?:"running"|"expired";navigating:boolean;header:ReactNode;
  onThread:(id:string,title:string,state:"running"|"waiting"|"done"|"interrupted"|"expired")=>void;
  onReload:()=>void;
}
function duration(ms?:number) {
  if(ms===undefined)return "";
  const seconds=Math.max(1,Math.round(ms/1000));
  return seconds<60?seconds+" 秒":Math.floor(seconds/60)+" 分 "+(seconds%60)+" 秒";
}
/** 阶段保留原顺序，仅连续工具记录组成可折叠分组。 */
type TimelineItem = { kind: "stage"; text: string } | { kind: "tool"; items: string[] };

/** 将当前业务事件与历史进度整理为相同的显示结构。 */
function progressTimeline(progress: ProgressEntry[]): TimelineItem[] {
  const timeline: TimelineItem[] = [];
  for (const { kind, text } of progress) {
    if (!text) continue;
    const last = timeline.at(-1);
    if (kind !== "tool") timeline.push({ kind, text });
    else if (last?.kind === "tool") last.items.push(text);
    else timeline.push({ kind, items: [text] });
  }
  return timeline;
}
/** 分组计数来自全部可见步骤，分页切换保留序号及重复的同名操作。 */
const ToolGroup = memo(
  /** 展开连续的工具进度，运行中的末组随新增步骤更新。 */
  function ToolGroup({ items, active }: { items: string[]; active: boolean }): ReactElement {
    const { rows, offset, pager } = useTurnPage(items, "分析步骤分页", active);
    return <details className={styles.toolGroup}>
      <summary><Terminal size={14} aria-hidden/>
        <span>{active ? "正在执行 " : "已执行 "}{items.length} 个分析步骤</span><ChevronRight size={14} aria-hidden/>
      </summary>
      {pager}
      <ol start={offset + 1}>{rows.map(
        /** 使用组内原始序号区分同名步骤。 */
        (step: string, i: number): ReactElement => <li key={offset + i}>{step}</li>,
      )}</ol>
    </details>;
  },
);
/** 展示服务端公开的过程和已确认的终态，连接暂时丢失时不推定任务已失败。 */
function Process({turn,running,waiting,disconnected,shopId,sessionId,windowLabel}:{
  shopId?:string;sessionId?:string;windowLabel:string;
  turn:Exchange;running:boolean;waiting:boolean;disconnected:boolean;
}):ReactElement{
  const space = useContext(SpaceContext);
  const read = turn.sources?.some(
    /** 检索命中和仅提供的文件不能显示为已读。 */
    (source: ChatSource): boolean => source.stage === "read" || source.stage === "cited",
  );
  const phase=running?"正在分析":disconnected?"连接中断":turn.errorCode==="user_stopped"?"已手动停止":turn.error?"分析已中断":waiting?"等待补充资料":read?"已查看经营数据":"分析过程";
  const timeline=useMemo(
    /** 仅在进度快照变化时重组时间线。 */
    (): TimelineItem[] => progressTimeline(turn.progress), [turn.progress],
  );
  return <details className={styles.steps} open={running}>
    <summary><span>{phase}</span><ChevronRight size={15} aria-hidden/></summary>
    {!running && turn.elapsedMs!==undefined && <small>用时 {duration(turn.elapsedMs)}</small>}
    {turn.evidenceScope === "store" && windowLabel && <p>{windowLabel}</p>}
    {turn.evidenceScope === "selectedFiles" && <p>仅用选中文件</p>}
    {timeline.length ? <div className={styles.progressTimeline}>{timeline.map(
      /** 运行中只有最后一个工具分组仍可能追加步骤。 */
      (item: TimelineItem, index: number): ReactElement => {
        if (item.kind !== "tool") {
          return <p className={styles.stageProgress} key={index}>{item.text}</p>;
        }
        return <ToolGroup key={index} items={item.items} active={running && index === timeline.length - 1}/>;
      },
    )}</div> : running && !turn.answer && <p role="status">正在提交问题…</p>}
    {!!turn.sources?.length && <TurnSources sources={turn.sources} shopId={shopId} sessionId={sessionId}/>}
    {shopId && space && sessionId && !running && !turn.error && !!turn.fieldEvidence?.length &&
      <button className={styles.evidenceLink} type="button" onClick={
        /** 只展示本轮可回看的现场记录。 */
        (): void => space.open({ mode: "sources", sessionId, fieldEvidence: turn.fieldEvidence })
      }><Database size={13}/>查看现场依据</button>}
  </details>;
}

/** 复制只写入本机剪贴板，写入经营笔记仍需原有资格检查与经营者确认。 */
function AnswerActions({ turn, shopId, sessionId }: {
  turn: Exchange; shopId?: string; sessionId?: string;
}): ReactElement {
  const space = useContext(SpaceContext);
  const [status, setStatus] = useState("");
  /** 不复制工具进度、处理方或授权元数据。 */
  async function copy(text: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setStatus("已复制");
    } catch {
      setStatus("无法访问剪贴板，请选中文字复制。");
    }
  }
  useEffect(
    /** 短暂反馈后收起，避免长期挤占阅读区。 */
    (): (() => void) | undefined => {
      if (!status) return;
      const timer = window.setTimeout(
        /** 让下一次复制能再次播报操作结果。 */
        (): void => setStatus(""), 2800,
      );
      /** 卸载后不再播报旧回答的操作结果。 */
      return (): void => window.clearTimeout(timer);
    }, [status],
  );
  return <div className={styles.answerActions}>
    <button type="button" aria-label="复制回答" title="复制回答" onClick={
      /** 只复制当前回答。 */
      (): void => void copy(turn.answer)
    }><Copy size={16}/></button>
    {turn.question.trim() && !turn.attachmentsOnly && <ActionMenu label="更多操作" className={styles.more} trigger={<Ellipsis size={18}/>}>
      <button type="button" onClick={
        /** 同时复制本人问题和本轮回答。 */
        (): void => void copy(turn.question + "\n\n" + turn.answer)
      }><Copy/>复制本轮问答</button>
      {shopId && space && sessionId && turn.turnId && turn.evidenceScope === "store" && !turn.skipped &&
        !turn.noteProposals?.length && !turn.supplement &&
        <button type="button" onClick={
          /** 仅允许店主主动保存已完成且可写入笔记范围内的本轮原话。 */
          (): void => space.open({ mode: "note", sessionId, turnId: turn.turnId, question: turn.question })
        }><NotebookPen/>将店主消息存为笔记</button>}
    </ActionMenu>}
    {status && <span role="status">{status}</span>}
  </div>;
}

/** 单店和跨店共用消息订阅，离开页面只释放本组件的连接。 */
export function Conversation(props:Props):ReactElement {
  const {shopId,shopName,period,asOf,location,enabled,shopAddress,mapPin,
  initial,draftKey,fileDraft,connectionRef,header,mode,navigating,onThread,onReload,processor}=props;
  const storage=diagnosisStorage(props);
  const [thread,setThread]=useState<Thread>(initial);
  const [busy,setBusy]=useState(false);
  const pane=useRef<HTMLDivElement>(null);
  useEffect(()=>{
    const hash=window.location.hash.slice(1);
    if(hash.startsWith("b1-turn-"))document.getElementById(hash)?.scrollIntoView?.({block:"start"});
  },[initial]);
  const follow=useRef(true);
  const [showLatest, setShowLatest] = useState(false);
  const windowLabel = useMemo(
    /** 只展示会话已绑定的默认统计窗口，具体工具口径以各自回执为准。 */
    (): string => {
      const time = Date.parse(thread.asOf);
      if (!Number.isFinite(time)) return "";
      const range = diagnosisWindows(period, new Date(time)).current;
      const start = Date.parse(range.start);
      const cutoff = "截止 " + formatDiagnosisTimestamp(time);
      // 本周结束端点就是本次截止时间，上周整周及尚无累计的空区间另列截止时刻。
      const span = period === "week" && start < time
        ? formatDiagnosisTimestamp(start) + " 起，" + cutoff + "（不含）"
        : formatDiagnosisWindow(range) + " · " + cutoff;
      return "默认统计区间 · " + span + " · 默认按" + diagnosisTimeZone.label;
    }, [period, thread.asOf],
  );
  // 较旧的已完成轮次不会因为后来的请求失败而重新成为待答问题。
  const completed=thread.turns.findLast(turn=>!turn.error);
  const pending=completed?.responded ? undefined : completed?.clarification;
  const [expiredId,setExpiredId]=useState<string|null>(null);
  const expired=Boolean(pending && ((mode==="expired" && initial.turns.includes(completed!)) || (expiredId && expiredId===pending.id)));
  const question=expired?undefined:pending;
  const [resolved, setResolved] = useState<{ id: string; items: FileRef[] }>();
  const last = thread.turns.at(-1);
  // 普通追问沿用最近一问的仅文件边界，不能因为文件不可用或移除而切到门店。
  const continueRestricted = Boolean(shopId && !question && last?.evidenceScope === "selectedFiles");
  const questionId = String(question?.id ?? (continueRestricted ? last?.runId ?? last?.turnId ?? thread.turns.length : ""));
  const resolveFiles = useCallback(
    /** 仅将当前待答问题下重新鉴权的文件版本交回输入框。 */
    (items: WorkspaceItem[]): void => {
      if (questionId) setResolved({ id: questionId, items: items.map(toFileRef) });
    }, [questionId],
  );
  const inheritedIds = shopId && question ? completed?.workspaceFileIds :
    continueRestricted && !last?.error && thread.sessionId && !last?.draftId ? last?.workspaceFileIds : undefined;
  const inheritedFiles = resolved?.id === questionId ? resolved?.items : undefined;
  const visibleIds = question ? inheritedIds : inheritedIds?.filter(
    /** 逐问图片许可不继承。失效版本留在输入区，明确移除后才能继续。 */
    (id: string): boolean => !inheritedFiles?.find(
      /** 只相信本次工作区复核返回的文件类型。 */
      (file: FileRef): boolean => file.id === id,
    )?.mime?.startsWith("image/"),
  );
  const awaitingFiles = Boolean(inheritedIds?.length && resolved?.id !== questionId);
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
  const formId = useId();
  const reselectRef = useRef<((files: FileRef[]) => void) | null>(null);
  const keyBase="b1:composer:v2:"+storage+":"+(thread.sessionId||draftKey)+":";
  const composerKey=keyBase+(question?.id||"message");
  const base=chatEndpoint(props,"runs");
  const localConnection=useRef<AbortController|null>(null);
  const [activeRun, setActiveRun] = useState<ClientRun>();
  const [connectionNotice,setConnectionNotice]=useState("");
  // 游标只与本页内已应用的内容配对，刷新后由服务端历史和完整回放恢复。
  const [unconfirmed,setUnconfirmed]=useState<{ submission: Submission; after: number }>();
  // 仅在本页明确未受理时恢复对应输入框，已受理和待对账的写入不带到下轮。
  const [rejected, setRejected] = useState<Pick<UserInput, "captureText" | "pin"> & { key: string }>();
  const [stopping,setStopping]=useState(false);
  const [recoveryFailed,setRecoveryFailed]=useState(false);
  const recoveryCallback=useRef<()=>void>(()=>{});
  /** 用户在底部时跟随新增正文。异步恢复附件也可能改变对话区可见高度。 */
  function followLatest(): void {
    if (follow.current && pane.current) pane.current.scrollTop = pane.current.scrollHeight;
  }
  useEffect(followLatest, [thread]);
  const hasTurns = Boolean(thread.turns.length);
  useEffect(
    /** 追问输入区变高后仍能看到回答，向上翻阅历史时不抢滚动位置。 */
    (): (() => void) | undefined => {
      if (!pane.current || typeof ResizeObserver === "undefined") return;
      const observer = new ResizeObserver(followLatest);
      observer.observe(pane.current);
      /** 切换到空会话或卸载时解除当前记录区的观察。 */
      return (): void => observer.disconnect();
    }, [hasTurns],
  );
  /** 绑定一次提交或恢复操作。仅有新输入才能提交，已有编号只可查询和订阅。 */
  async function execute(input?:UserInput,saved?:Submission,resume?:ClientRun,after:number=0):Promise<boolean> {
    if(!enabled || (connectionRef.current && !connectionRef.current.signal.aborted))return false;
    const active=new AbortController();
    localConnection.current=active;connectionRef.current=active;
    if(!saved?.runId || saved.runId!==activeRun?.runId){
      setActiveRun(undefined);
      setStopping(false);
    }
    setBusy(true);setUnconfirmed(undefined);
    if (input) { follow.current = true; setShowLatest(false); }
    setRejected(undefined);
    let sessionId=thread.sessionId,admitted=false,finished=false,wasFailure=false,uncertain=false,userStopped=false;
    const submission: Submission = saved ? { ...saved } : {
      requestId: resume?.requestId ?? requestUuid(), sessionId, runId: resume?.runId,
      clarificationId: input?.clarificationId, draftId: input && fileDraft.getLocation(false).draftId,
    };
    const prior = thread.turns.find(
      /** 重连时沿用当前轮次已展示的消息，避免生成重复气泡。 */
      (item: Exchange): boolean => item.requestId === submission.requestId,
    );
    const previous = thread.turns.filter(
      /** 从原来的位置取下当前轮，随后由完整回放更新。 */
      (item: Exchange): boolean => item !== prior,
    );
    const scopeKey=submissionKey(storage,sessionId||draftKey);
    const payload = input && JSON.stringify({
      message: input.message, sessionId, period, asOf, evidenceScope: input.evidenceScope, processorId: processor?.id,
      responses: input.responses, clarificationId: input.clarificationId, skip: input.skip,
      ...(shopId ? {
        draftId: submission.draftId, confirmedGoal: input.confirmedGoal,
        workspaceFileIds: input.workspaceFileIds, imageFileIds: input.imageFileIds,
        imageScope: input.imageFileIds?.length && !input.clarificationId && !input.location && !input.captureText ? "session" : undefined,
        attachmentsOnly: input.attachmentsOnly, location: input.location,
        captureText: input.captureText,
      } : {}),
    });
    const replyId = submission.clarificationId;
    let draftToClear=replyId&&sessionId?"b1:composer:v2:"+storage+":"+sessionId+":"+replyId:composerKey;
    let cursor = prior ? after : 0;
    const turn: Exchange = {
      turnId: prior?.turnId,
      fieldEvidence: prior?.fieldEvidence,
      noteProposals: prior?.noteProposals, supplement: prior?.supplement, report: prior?.report,
      runId: submission.runId,
      question: input?.message ?? prior?.question ?? resume?.question ?? "",
      answer: prior?.answer ?? "", progress: prior?.progress ?? [], sources: prior?.sources,
      requestId: submission.requestId, skipped: input?.skip ?? prior?.skipped,
      attachmentsOnly: input?.attachmentsOnly ?? prior?.attachmentsOnly,
      workspaceFiles: input?.workspaceFiles ?? prior?.workspaceFiles,
      workspaceFileIds: input?.workspaceFileIds ?? prior?.workspaceFileIds,
      draftId: submission.draftId,
      evidenceScope: input?.evidenceScope ?? prior?.evidenceScope,
    };
    // 仅在用户提交或订阅恢复时执行，以服务端受理时间覆盖。
    let started=Date.now();
    /** 每次异步恢复后确认订阅仍属于当前页面。 */
    const current = (): boolean => !active.signal.aborted && connectionRef.current === active;
    const steps: ProgressEntry[] = [];
    const sources: ChatSource[] = [];
    let scheduled: ReturnType<typeof setTimeout> | undefined;
    /** 同批回放只更新一次视图，保留未变化的进度与来源快照供列表复用。 */
    const show = (): void => {
      scheduled = undefined;
      if (!current()) return;
      if (steps.length) {
        turn.progress = turn.progress.concat(steps);
        steps.length = 0;
      }
      if (sources.length) {
        turn.sources = mergeChatSources(turn.sources, sources);
        sources.length = 0;
      }
      setThread({ asOf, sessionId, turns: [...previous, { ...turn }] });
    };
    /** 只为本次订阅展示网络和对账进度。 */
    const notice = (text: string): void => { if (current()) setConnectionNotice(text); };
    /** 以服务端的回执为准绑定会话，避免在历史记录和回放之间重复显示本轮。 */
    function assign(run:ClientRun):void {
      if (submission.draftId) fileDraft.release(submission.draftId);
      turn.draftId = undefined;
      admitted=true;sessionId=run.sessionId;turn.runId=run.runId;
      // 查询回执可能已经到达终态，回放历史消息时不再提供停止入口。
      setActiveRun(run.status==="accepted" || run.status==="running" || run.status==="stopping" ? run : undefined);
      if(run.status==="stopping")setStopping(true);
      if(run.createdAt && Number.isFinite(Date.parse(run.createdAt)))started=Date.parse(run.createdAt);
      turn.question = run.question;
      turn.evidenceScope = run.evidenceScope;
      turn.attachmentsOnly = run.attachmentsOnly;
      turn.skipped = run.skipped ?? turn.skipped;
      turn.supplement = run.supplement;
      if(run.workspaceFileIds)turn.workspaceFileIds=run.workspaceFileIds;
      const matching = previous.findIndex(
        /** 正在恢复的历史快照按相同业务运行编号去重。 */
        (item: Exchange): boolean => item.runId === run.runId,
      );
      if(matching>=0)previous.splice(matching,1);
      if(question && completed && replyId === question.id){
        const index=previous.indexOf(completed);if(index>=0)previous[index]={...completed,responded:true};
      }
      submission.runId = run.runId;
      submission.sessionId = sessionId;
      putSubmission(submissionKey(storage,sessionId),submission);
      if(scopeKey!==submissionKey(storage,sessionId))putSubmission(scopeKey,null);
      onThread(sessionId,previous[0]?.question||turn.question,"running");
      const boundDraft = "b1:composer:v2:" + storage + ":" + sessionId + ":message";
      bindComposer(draftToClear, boundDraft, run, shopId);
      draftToClear = boundDraft;
      notice("");show();
    }
    if(!sessionId && draftKey.startsWith("new:") && !resume){
      const url=new URL(window.location.href);
      if(!url.searchParams.has("draft") && !url.searchParams.has("sessionId")){
        url.searchParams.set("draft",draftKey.slice(4));writeDiagnosisScope(url,shopId);
        url.searchParams.set("period",period);url.searchParams.set("asOf",asOf);
        window.history.replaceState(window.history.state,"",url);
      }
    }
    putSubmission(scopeKey,submission);
    if(!resume&&!saved)show();
    notice(resume||saved?"正在恢复这轮诊断…":"正在提交问题…");
    try{
      const run=resume??await acceptRun(base,submission,payload,active.signal,notice);
      if(!current())return false;
      assign(run);
      let replaying = Boolean(prior) && cursor === 0;
      await watchRun(base,run,active.signal,
        /** 只根据服务端提交的有序事实更新视图，重连首帧后再替换上次中断的快照。 */
        (event:ChatEvent, sequence:number):void=>{
        if(!current())return;
        if (replaying) {
          turn.answer = "";
          turn.progress = [];
          turn.sources = [];
          turn.fieldEvidence = [];
          turn.noteProposals = [];
          replaying = false;
        }
        switch(event.type){
          case "session":
            if (event.supplement) turn.supplement = event.supplement;
            if(event.workspaceFileIds)turn.workspaceFileIds=event.workspaceFileIds;
            break;
          case "noteProposal": {
            const proposals = turn.noteProposals ?? [];
            const index = proposals.findIndex(
              /** 同一份提案的状态变化只更新原卡，不重复展示。 */
              (item: NoteProposal): boolean => item.id === event.proposal.id,
            );
            turn.noteProposals = index < 0 ? [...proposals, event.proposal] : proposals.with(index, event.proposal);
            break;
          }
          case "progress":
            if(event.text){
              const entry: ProgressEntry = { kind: event.kind, text: event.text };
              const previousStep = steps.at(-1) ?? turn.progress.at(-1);
              if(entry.kind==="tool"||previousStep?.text!==entry.text)steps.push(entry);
            }
            break;
          case "source":
            sources.push(event.source);
            break;
          case "evidence":turn.fieldEvidence=[...(turn.fieldEvidence??[]),event.evidence];break;
          case "delta":turn.answer+=event.text;break;
          case "answer":
          case "done":
            // 两种事件均携带正文快照，归档阶段的空确认不能擦除已展示的回答。
            turn.answer=event.text||turn.answer;
            turn.turnId=event.turnId??turn.turnId;
            if (event.type === "done") turn.report = event.report;
            finished=event.type==="done";break;
          case "clarification": {
            const { type, text, report, turnId, ...clarification } = event;
            turn.report = report;
            turn.turnId = turnId ?? turn.turnId;
            turn.answer = text;
            turn.clarification = clarification;
            finished = type === "clarification";
            break;
          }
          case "error":{
            turn.report = event.report;
            turn.turnId = event.turnId ?? turn.turnId;
            turn.answer=event.partialText??turn.answer;
            turn.error=event.text;turn.errorCode=event.code;wasFailure=true;finished=true;userStopped=event.code==="user_stopped";
            break;
          }
        }
        cursor = sequence;
        scheduled ??= setTimeout(show, 0);
      },notice,cursor);
      return finished && !wasFailure;
    }catch(error){
      if(!current())return false;
      if(admitted || error instanceof PendingReceipt){uncertain=true;setUnconfirmed({submission,after:cursor});}
      else if (input?.captureText || input?.pin) {
        setRejected({ key: composerKey, captureText: input.captureText, pin: input.pin });
      }
      turn.error=error instanceof Error?error.message:"暂时无法读取诊断，请重试。";
      wasFailure=true;
      return false;
    }finally{
      clearTimeout(scheduled);
      if(current()){
        if(!uncertain)turn.elapsedMs=Math.max(0,Date.now()-started);
        if(finished && (!wasFailure||userStopped))clearComposer(draftToClear);
        if(!uncertain && (finished || !admitted)){
          putSubmission(scopeKey,null);
          if(sessionId)putSubmission(submissionKey(storage,sessionId),null);
        }
        show();connectionRef.current=null;localConnection.current=null;
        if(!uncertain)setActiveRun(undefined);
        setBusy(false);setStopping(false);setConnectionNotice("");
        if(sessionId&&!uncertain)onThread(sessionId,previous[0]?.question||turn.question,
          wasFailure?(question&&!admitted?"waiting":"interrupted"):turn.clarification?"waiting":"done");
      }
    }
  }
  async function send(input:UserInput):Promise<boolean>{
    if(!input.message.trim() || navigating || !enabled)return false;
    return execute(input);
  }
  /** 只停止已受理的运行。断流时仍可请求停止，随后按原游标核对终态。 */
  async function stop():Promise<void>{
    if(!activeRun || stopping || navigating || (!localConnection.current && !unconfirmed))return;
    const connection = localConnection.current ?? new AbortController();
    if(unconfirmed){
      if(connectionRef.current || unconfirmed.submission.runId!==activeRun.runId)return;
      localConnection.current=connection;
      connectionRef.current=connection;
    }
    setStopping(true);
    try {
      await requestRunStop(base,activeRun.runId);
    } catch(error){
      if(!connection.signal.aborted && localConnection.current===connection){
        setStopping(false);setConnectionNotice(error instanceof Error?error.message:"停止请求未确认，请重试。");
      }
      return;
    } finally {
      if(unconfirmed && connectionRef.current===connection){
        connectionRef.current=null;
        localConnection.current=null;
      }
    }
    if(unconfirmed && !connection.signal.aborted)await execute(undefined,unconfirmed.submission,undefined,unconfirmed.after);
  }
  const modeAtMount=useRef(mode);
  useEffect(
    /** 让恢复逻辑使用当前会话的状态，避免已卸载组件更新历史。 */
    ():void=>{
    /** 优先对账本页已提交的请求，换设备时按业务会话查询。 */
    recoveryCallback.current=():void=>{
      if(!enabled || localConnection.current || connectionRef.current)return;
      const key = submissionKey(storage,initial.sessionId||draftKey);
      const saved = getSubmission(key);
      if (saved) {
        const recorded = initial.turns.find(
          /** 另一台设备可能已完成本轮并继续追问，不能将旧结果移到新消息之后。 */
          (item: Exchange): boolean => item.requestId === saved.requestId,
        );
        if (!recorded || (modeAtMount.current === "running" && recorded === initial.turns.at(-1))) {
          void execute(undefined,saved);
          return;
        }
        putSubmission(key, null);
        if (saved.draftId) fileDraft.release(saved.draftId);
        if (initial.sessionId && (!recorded.error || recorded.errorCode === "user_stopped")) {
          const prefix = "b1:composer:v2:" + storage + ":" + initial.sessionId + ":";
          clearComposer(prefix + "message");
          if (saved.clarificationId) clearComposer(prefix + saved.clarificationId);
        }
      }
      if(modeAtMount.current!=="running"||!initial.sessionId)return;
      const discovery=new AbortController();
      localConnection.current=discovery;connectionRef.current=discovery;
      void findRun(base,"sessionId",initial.sessionId,discovery.signal).then(
        /** 只接回仍属于当前会话的运行。 */
        (run:ClientRun|null):void=>{
        if(discovery.signal.aborted || connectionRef.current!==discovery)return;
        localConnection.current=null;connectionRef.current=null;
        if(run)void execute(undefined,undefined,run);
        else setRecoveryFailed(true);
      }).catch(
        /** 查不到状态时提供手动刷新，不凭空新建运行。 */
        ():void=>{
        if(!discovery.signal.aborted&&connectionRef.current===discovery){
          localConnection.current=null;connectionRef.current=null;setRecoveryFailed(true);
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
    <div className={styles.stage} data-empty={!hasTurns}>
    {!hasTurns?<div className={styles.welcome}>
      <h2>{shopId?"今天想聊聊店里的什么事？":"想比较各家门店的哪些表现？"}</h2>
    </div>:<div className={styles.transcript} ref={pane} aria-label="对话记录" tabIndex={0}
      onScroll={
        /** 用户上翻时暂停自动跟随，回到底部后继续跟随。 */
        (event: UIEvent<HTMLDivElement>): void => {
          const node = event.currentTarget;
          follow.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48;
          setShowLatest(!follow.current);
        }
      }>
      {thread.turns.map(
        /** 在同一视图呈现历史和正在订阅的轮次，操作只依赖业务回执。 */
        (turn:Exchange,i:number):ReactElement=>{
        const running=busy && i===thread.turns.length-1;
        const disconnected=Boolean(unconfirmed && turn.requestId===unconfirmed.submission.requestId);
        const delivered=!!turn.turnId && !running && !disconnected && !turn.error && !turn.errorCode;
        const processTurn=delivered || !turn.sources?.length ? turn : { ...turn, sources: turn.sources.filter(
          /** 在途事件和旧历史可能含有未交付的成果，分析过程里也不能展示其下载入口。 */
          (source: ChatSource): boolean => !source.generated,
        ) };
        const hasFiles = !!shopId && Boolean(turn.workspaceFileIds?.length);
        const showQuestion=turn.question && !(hasFiles && turn.attachmentsOnly);
        return <article className={styles.exchange} key={i} id={turn.turnId?"b1-turn-"+turn.turnId:undefined}>
          {(hasFiles || showQuestion) && <div className={styles.userMessage} aria-label="店主消息">
            <span className={styles.srOnly}>你：</span>
            {hasFiles && (turn.draftId ? <small>待确认附件 · {turn.workspaceFileIds?.length} 份</small> :
              <InputFiles shopId={shopId} location={thread.sessionId ? { sessionId: thread.sessionId } : {}}
                ids={turn.workspaceFileIds} files={turn.workspaceFiles} active={running}
                onReselect={enabled && processor && !busy && !unconfirmed && mode !== "running" && !awaitingFiles && !navigating ?
                  /** 只向当前输入框追加图片，等待店主主动发送。 */
                  (files: FileRef[]): void => reselectRef.current?.(files) : undefined}
                resolveFailure={continueRestricted && turn === last}
                onResolved={(question && turn === completed) || (continueRestricted && turn === last && !running) ? resolveFiles : undefined}/>)}
            {showQuestion&&<div className={styles.user}>{turn.question}</div>}
            {shopId && turn.supplement && <SupplementCard supplement={turn.supplement} period={period} asOf={asOf}/>}
          </div>}
          <div className={styles.reply}>
            {(running || disconnected || turn.errorCode || turn.progress.length>0 || turn.elapsedMs!==undefined ||
              !!processTurn.sources?.length || !!turn.fieldEvidence?.length) &&
              <Process turn={processTurn} shopId={shopId} sessionId={thread.sessionId} windowLabel={windowLabel} running={running} waiting={Boolean(question && turn===completed)} disconnected={disconnected}/>}
            {turn.clarification?<div className={styles.pending}><strong>{turn.answer}</strong>
              {turn.clarification.questions.map((q,j)=><div key={j}>{q!==turn.answer && <p>{q}</p>}{turn.clarification?.descriptions?.[j] && <p>{turn.clarification.descriptions[j]}</p>}</div>)}</div>
              : turn.answer && <Answer text={turn.answer}/>}
            {shopId && thread.sessionId && turn.sources && delivered &&
              <AnalysisCards shopId={shopId} sessionId={thread.sessionId} sources={turn.sources}/>}
            {shopId && thread.sessionId && turn.turnId && turn.report && !running && <ReportCard key={turn.turnId}
              report={turn.report} answer={turn.answer} shopId={shopId} sessionId={thread.sessionId} turnId={turn.turnId}/>}
            {turn.report && !running && !turn.error && !turn.answer.trim() &&
              <p role="alert" className={styles.error}>本轮答复未完成，可单独查看报告。</p>}
            {shopId && thread.sessionId && !running && turn.errorCode !== "user_stopped" && turn.evidenceScope === "store" &&
              !turn.skipped && !turn.attachmentsOnly && !disconnected &&
              turn.noteProposals?.map(
                /** 仅在本店终态后处理待确认提案，提案失败不影响分析和报告。 */
                (proposal: NoteProposal): ReactElement | null => thread.sessionId ? <OperatingNoteCard
                  key={proposal.id} proposal={proposal} shopId={shopId} sessionId={thread.sessionId}/> : null,
              )}
            {turn.answer.trim() && !turn.clarification && !running && !turn.error && !disconnected &&
              <AnswerActions turn={turn} shopId={shopId} sessionId={thread.sessionId}/>}
            {turn.error && <p className={styles.error} role="alert">{turn.error}</p>}
          </div></article>;
      })}
    </div>}
    <div className={styles.foot}>
    {showLatest && <button type="button" className={styles.latest} aria-label="回到最新" title="回到最新" onClick={
      /** 仅由经营者主动恢复自动跟随。 */
      (): void => { follow.current = true; setShowLatest(false); followLatest(); }
    }><ArrowDown size={18}/></button>}
    {enabled && expired && <p className={styles.statusNote}>上次补数已超时，可重新发送经营问题。</p>}
    {connectionNotice&&<p className={styles.statusNote} role="status">{connectionNotice}</p>}
    {recoveryFailed && mode==="running"&&!busy && <p className={styles.statusNote}>暂时无法确认诊断进度。<button type="button" onClick={onReload}>刷新进度</button></p>}
    {!enabled?<InactiveComposer allShops={!shopId}/>:(unconfirmed || busy)?<div className={styles.runningBar}>
      {!!activeRun?.imageFileIds?.length && <small>停止后不再发送图片，已发送的画面无法撤回。</small>}
      {unconfirmed && <button type="button" disabled={navigating || stopping} onClick={
        /** 继续已确认的运行，携带页面最后实际应用的序号。 */
        ():void=>void execute(undefined,unconfirmed.submission,undefined,unconfirmed.after)
      }>重新连接</button>}
      {(!unconfirmed || activeRun) && <div className={styles.composer}>
        {shopId && <button type="button" className={styles.add} disabled aria-label="添加资料"><Plus size={23}/></button>}
        <textarea className={styles.message} rows={1} disabled aria-label="想分析的经营问题" placeholder="继续追问"/>
        <button type="button" className={styles.send} aria-label={stopping?"正在停止诊断…":"停止诊断"}
          title={stopping?"正在停止诊断…":"停止诊断"} disabled={!activeRun || stopping || navigating} onClick={
        /** 使用同一停止入口撤回本次运行的图片授权，等待服务端确认。 */
        (): void => void stop()
      }><Square size={14} fill="currentColor" aria-hidden/></button></div>}
    </div>:mode!=="running" && (
      awaitingFiles ? <p role="status" className={styles.statusNote}>请先在上条消息中核对附件，读取失败时可重新读取。</p> :
      <ReplyComposer formId={formId} key={composerKey} storageKey={composerKey} question={question} hasThread={hasTurns}
        getLocation={fileDraft.getLocation} processor={processor} inheritedIds={visibleIds} reselectRef={reselectRef}
        continueRestricted={continueRestricted} inheritedFiles={inheritedFiles}
        shopId={shopId} shopName={shopName} mapPin={mapPin} sessionId={thread.sessionId}
        rejected={rejected?.key === composerKey ? rejected : undefined}
        inheritedScope={question ? completed?.evidenceScope : undefined}
        address={shopAddress||location?.label} onSend={send}/>)}
    {hasTurns && <small className={styles.disclaimer}>经营建议仅供参考</small>}
    </div>
    {!hasTurns && !thread.sessionId && enabled && processor &&
      <StarterQuestions key={storage + ":" + draftKey + ":" + processor.id + ":" + period}
        endpoint={chatEndpoint(props, "starters")} processorId={processor.id} period={period} asOf={asOf}
        formId={formId} disabled={busy || navigating}/>}
    </div>
  </section>;
}
