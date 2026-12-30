/** B2 单条评价编辑。详情传递商家主动选择的意图，正式版本由保存队列和服务器回执确定。 */
"use client";

import { useEffect, useEffectEvent, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import { ArrowLeft, ArrowUp, CheckCheck, ChevronDown, ChevronLeft, ChevronRight, Copy, History, LoaderCircle, RefreshCw, Save, Scissors, ShieldAlert, Sparkles, Square, Star, Undo2 } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import { ReplyLaunch } from "./reply-launch";
import {
  b2ArchivedDraft, b2MerchantMessages, b2RequestMessage, b2RequestSchema, b2TaskRisk, b2ShortcutSchema,
  type B2HandlingStatus, type B2Message, type B2ReviewInput, type B2SendMessage, type B2Shortcut, type B2Task,
} from "@/domain/b2/schema";
import { B2ApiError, b2Request, b2ReviewTime, b2Time } from "./api";
import { useTaskDraft } from "./use-task-draft";
import styles from "./task-editor.module.css";

/** 编辑器收集意图，版本须等排队的正文保存完毕后再附上。 */
type Intent<T = B2SendMessage> = T extends B2SendMessage ? Omit<T, "revision"> : never;
/** 快捷按钮与失败回显共用展示文字，交互只发送动作码。 */
const shortcutLabels: Record<B2Shortcut, string> = {
  /** 缩短当前稿。 */
  shorten: "简短一些",
  /** 调整当前表达。 */
  rephrase: "换个说法",
};

/** 回执由列表同步，单条审核必须先取得最新已保存版本。 */
interface TaskEditorProps {
  task: B2Task; onTask: (next: B2Task) => void; autoGenerate?: boolean;
  onDismiss?: () => void;
  position?: number; count?: number;
  onPrevious?: () => void; onNext?: () => void;
  onReview?: (action: B2ReviewInput["action"], current: B2Task) => Promise<void>;
}

/** 核实提示只在商家侧显示，不进入稿件。风险原因沿用服务端批量资格的判断。 */
const merchantTips: Record<NonNullable<ReturnType<typeof b2TaskRisk>>, string> = {
  /** 涉及款项。 */
  payment: "发送前请核对订单和实际支付或退款记录。",
  /** 食品或人身安全。 */
  safety: "请先确认顾客的情况，并核对现场记录。",
  /** 争议双方陈述可能不同。 */
  dispute: "请核对事发经过和当班记录。",
  /** 草稿提到具体承诺或处置。 */
  commitment: "请确认稿件中的承诺和处理情况属实。",
  /** 模型明确要求核实或旧任务留有疑问。 */
  human_review: "请核对顾客提到的情况和门店处理记录。",
};

/** 只展示有可信目标的重试。旧任务无法确定当时的输入时，要求商家重新选择。 */
function retryTarget(task: B2Task): { id: string; label: string } | undefined {
  if (!task.runError) return undefined;
  const request = b2RequestSchema.safeParse(task.request).data;
  if (!request) return undefined;
  const label = request.action === "draft" ? "起草回复" :
    "shortcut" in request ? shortcutLabels[request.shortcut] : b2RequestMessage(task)?.content;
  return label ? { id: request.id, label } : undefined;
}

/** 任务切换时独立保存组件状态，旧请求不能写入新任务的编辑框。 */
export function TaskEditor(props: TaskEditorProps): ReactElement {
  return <TaskEditorSession key={props.task.id} {...props} />;
}

/** 保存、改写与处理记录共享服务器版本；复制不依赖保存或确认成功。 */
function TaskEditorSession({
  task: incoming, onTask, autoGenerate = false, onDismiss, onReview, position, count, onPrevious, onNext,
}: TaskEditorProps): ReactElement {
  const [busy, setBusy] = useState(""), [cancelling, setCancelling] = useState(false);
  const { state, latest, live, saving, endpoint, editDraft, takeServer, accept, enqueue, patch, saveDraft, readLatest } =
    useTaskDraft(incoming, onTask, Boolean(busy || (incoming.run && !incoming.automation)));
  const { task, edit, pause, previous } = state;
  const draft = edit?.value ?? task.draft;
  const conflict = pause === "conflict";
  const [composer, setComposer] = useState("");
  const handlingBase = JSON.stringify([task.handlingStatus, task.handlingNote]);
  const [handlingEdit, setHandlingEdit] = useState<{ base: string; status: B2HandlingStatus; note: string } | null>(null);
  const handlingStatus = handlingEdit?.base === handlingBase ? handlingEdit.status : task.handlingStatus;
  const handlingNote = handlingEdit?.base === handlingBase ? handlingEdit.note : task.handlingNote;
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState(""), [pollError, setPollError] = useState("");
  const busyRef = useRef(""), copyingRef = useRef(false), autoStarted = useRef(false);
  const messageRequest = useRef<AbortController | null>(null);
  const archived = Boolean(task.manuallyRepliedAt || task.decision);
  const snapshot = b2ArchivedDraft(task);
  const risk = b2TaskRisk({ ...task, draft });
  const tip = risk && task.handlingStatus !== "resolved" ? merchantTips[risk] : "";
  const draftDirty = draft.trim() !== task.draft;
  const generating = busy === "send" || Boolean(task.run || task.automation);
  const disabled = Boolean(busy || generating || pause);
  const editingBlocked = Boolean(busy || (task.run && !task.automation));
  const history = b2MerchantMessages(task);
  const retry = retryTarget(task);
  const hasSupplement = history.length > 0 || Boolean(task.facts.verifiedFacts || task.facts.completedActions);

  /** 未受理的操作不清空输入，连接异常时读取一次以确认实际保存情况。 */
  async function recover(failure: unknown): Promise<void> {
    if (!live.current) return;
    if (failure instanceof B2ApiError && failure.task) accept(failure.task);
    else {
      try { accept((await b2Request<{ task: B2Task }>(endpoint)).task); } catch { /* 保留当前任务与编辑。 */ }
    }
    if (live.current && !(failure instanceof B2ApiError && failure.task?.runError)) {
      setError(failure instanceof Error ? failure.message : "操作未完成，请重试。");
    }
  }

  useEffect(/** 轮询运行中的任务，外部新版也要保留编辑起点。 */ (): (() => void) | undefined => {
    if (!generating) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    /** 等上一次读取完成再安排下一次，避免轮询堆积。 */
    async function poll(): Promise<void> {
      try {
        const body = await b2Request<{ task: B2Task }>(endpoint, { signal: controller.signal });
        if (!controller.signal.aborted) { accept(body.task); setPollError(""); }
      } catch (failure) {
        if (!controller.signal.aborted) setPollError(failure instanceof Error ? failure.message : "连接暂时中断，正在重新读取任务。");
      } finally { if (!controller.signal.aborted) timer = setTimeout(poll, 1800); }
    }
    timer = setTimeout(poll, 700);
    return /** 切换任务或结束运行时中止旧轮询。 */ (): void => { controller.abort(); clearTimeout(timer); };
  }, [accept, endpoint, generating]);

  /** 队列等待期间可能收到复制或轮询回执。除本地编辑同步外，新版本必须由商家重新确认。 */
  function stillCurrent(): boolean {
    if (!live.current) return false;
    const current = latest.current;
    if (current.task.revision === task.revision) return true;
    if (current.pause) return false;
    if (draftDirty && !current.task.run && !current.task.decision && !current.task.manuallyRepliedAt &&
      (current.edit?.value ?? current.task.draft).trim() === draft.trim()) return true;
    setError("这条回复有更新，请核对后再操作。");
    return false;
  }

  /** 单次点击只发送一种意图。未被服务器受理的商家文字仍可修改或重发。 */
  async function send(intent: Intent): Promise<void> {
    const input = "message" in intent ? intent.message : undefined;
    if (input === "" || busyRef.current || latest.current.task.run || latest.current.pause) return;
    busyRef.current = "send"; setBusy("save"); setError(""); setNotice(""); setPollError("");
    try {
      const next = await enqueue(/** 只按点击时核对的正文请求生成。 */ async (): Promise<B2Task | null> =>
        stillCurrent() ? saveDraft() : null);
      if (!next || !live.current || latest.current.pause || next.decision || next.manuallyRepliedAt) return;
      setBusy("send");
      const controller = new AbortController();
      messageRequest.current = controller;
      try {
        const body = await b2Request<{ task: B2Task }>(endpoint + "/messages", {
          method: "POST", signal: controller.signal, body: JSON.stringify({ revision: next.revision, ...intent }),
        });
        if (!controller.signal.aborted) {
          accept(body.task, { generatedFrom: next });
          if (input && live.current) setComposer("");
        }
      } catch (failure) {
        if (!controller.signal.aborted) await recover(failure);
        const rejected = failure instanceof B2ApiError && !failure.task && failure.status < 500;
        if (input && live.current && !rejected) {
          const messages = b2MerchantMessages(latest.current.task);
          const saved = messages.some(/** 新原话必须属于这次提交后的回执。 */ (entry: B2Message): boolean =>
            entry.source === "merchant" && entry.content === input &&
            !next.messages.some(/** 相同历史文字不能证明这次提交成功。 */ (old: B2Message): boolean => old.id === entry.id));
          if (saved) { setComposer(""); setNotice("补充内容已保留。"); }
        }
      } finally { messageRequest.current = null; }
    } finally { busyRef.current = ""; if (live.current) setBusy(""); }
  }

  const startDraft = useEffectEvent(/** 新建入口采用本次渲染的最新队列。 */ (): void => { void send({ action: "draft" }); });
  useEffect(/** 仅新建入口主动起草，恢复、刷新和失败不自动重试。 */ (): void => {
    if (archived || pause || task.revision !== 1 || task.automation || !autoGenerate || autoStarted.current || draft.trim() ||
      task.messages.length || task.run || task.runError) return;
    autoStarted.current = true;
    startDraft();
  }, [archived, autoGenerate, draft, pause, task]);

  /** 串行执行处理进展和审核操作，冲突时仅接受明确的保存选择。 */
  async function action(name: string, operation: () => Promise<void>): Promise<void> {
    const current = latest.current;
    if (busyRef.current || (current.pause && name !== "resolve") ||
      (current.task.run && !(current.task.automation && (name === "save" || name === "skip")))) return;
    busyRef.current = name; setBusy(name); setError(""); setNotice("");
    try {
      await enqueue(/** 只对商家操作时看到的版本执行决定。 */ async (): Promise<void> => {
        if (stillCurrent()) await operation();
      });
    } catch (failure) { await recover(failure); }
    finally { busyRef.current = ""; if (live.current) setBusy(""); }
  }

  /** 提交基于屏幕上正在核对的版本，二次冲突重新展示双方正文。 */
  function confirmEdit(): void {
    void action("resolve", /** 按商家选择重试写入，保存函数负责核对回执。 */ async (): Promise<void> => {
      await saveDraft(task.revision);
    });
  }

  /** 等待自动起草和已在执行的任务均可取消。 */
  async function cancelRun(): Promise<void> {
    if ((!task.run && !task.automation) || cancelling || pause) return;
    setCancelling(true); setError("");
    try {
      const stopped = await enqueue(/** 仅停止商家刚确认的本次运行。 */ async (): Promise<B2Task | null> =>
        stillCurrent() ? patch({ action: "cancel_run" }) : null);
      if (!stopped) return;
      messageRequest.current?.abort();
      if (live.current) setNotice("已停止本次生成，现有草稿已保留。");
    } catch (failure) { await recover(failure); }
    finally { if (live.current) setCancelling(false); }
  }

  /** 本地复制先行。冲突中的编辑只进入剪贴板，不能登记成复制了其他版本。 */
  async function copyDraft(): Promise<boolean> {
    const value = archived && !pause ? snapshot : draft;
    if (!value.trim() || copyingRef.current) return false;
    copyingRef.current = true; setCopying(true); setError("");
    try {
      if (!await copyText(value)) throw new Error("浏览器未允许复制，请选中回复正文后手动复制。");
      if (live.current) setNotice(pause ? "已复制你的编辑" : "已复制回复");
      if (pause || latest.current.pause) return false;
      void enqueue(/** 剪贴板授权期间可能又有新输入，不能为旧稿回写正文。 */ async (): Promise<void> => {
        const current = latest.current;
        if (!live.current || current.pause || (!archived && (current.edit?.value ?? current.task.draft) !== value)) return;
        const next = archived ? current.task : await saveDraft();
        if (!next) throw new Error("正文尚未同步。");
        if (next.draft !== value.trim()) return;
        try { await patch({ action: "copied", draftVersion: next.draftVersion }); }
        catch (failure) {
          if (!(failure instanceof B2ApiError && failure.status === 409)) throw failure;
          const fresh = failure.task ?? (await b2Request<{ task: B2Task }>(endpoint)).task;
          accept(fresh);
          if (latest.current.pause || latest.current.task.draft !== value.trim()) return;
          await patch({ action: "copied", draftVersion: latest.current.task.draftVersion });
        }
      }).catch(/** 已完成本机复制，登记失败单独提示。 */ (): void => {
        if (live.current) setNotice("已复制回复，保存记录暂未同步。");
      });
      return live.current && (archived || (latest.current.edit?.value ?? latest.current.task.draft) === value);
    } catch (failure) {
      if (live.current) setError(failure instanceof Error ? failure.message : "复制未完成，请手动复制正文。");
      return false;
    } finally { copyingRef.current = false; if (live.current) setCopying(false); }
  }

  /** 仅手动输入进入消息，按钮文案不参与意图判断。 */
  function submit(event: FormEvent): void {
    event.preventDefault();
    void send({ action: "revise", message: composer.trim() });
  }

  /** 审核前等待手改稿落库，并以服务端实际回执作为本次审核依据。 */
  function review(choice: B2ReviewInput["action"]): void {
    if (!onReview || pause || (choice === "skip" ? editingBlocked : disabled)) return;
    void action(choice, /** 移回时不重写历史快照。 */ async (): Promise<void> => {
      const next = archived ? task : await saveDraft();
      if (next && live.current) await onReview(choice, next);
    });
  }

  /** 冲突和离线编辑仅在本标签暂存，正常关闭先补存防抖窗口内的编辑。 */
  function navigate(move?: () => void): void {
    if (!move) return;
    if (pause || (!draftDirty && !saving)) { move(); return; }
    void action("save", /** 编辑完毕才离开，防止列表展示旧版本。 */ async (): Promise<void> => {
      if (await saveDraft() && live.current) move();
    });
  }

  /** 问题处理进展独立于审核，已解决需要实际处理说明。 */
  function saveHandling(event: FormEvent): void {
    event.preventDefault();
    if (handlingStatus === "resolved" && !handlingNote.trim()) {
      setError("请填写实际处理结果。");
      return;
    }
    void action("handling", /** 先保存正文，避免提交过程中丢失编辑。 */ async (): Promise<void> => {
      if (!archived && !await saveDraft()) return;
      await patch({ action: "set_handling", handlingStatus, handlingNote });
      setNotice("处理记录已保存。");
    });
  }

  /** 只有人工登记才记录实际回复的时间和正文。 */
  function markReplied(): void {
    void action("replied", /** 使用实际保存过的回复版本。 */ async (): Promise<void> => {
      const next = archived ? task : await saveDraft();
      if (!next) return;
      await patch({ action: "mark_replied", draftVersion: next.draftVersion });
      setNotice("已登记人工回复。");
    });
  }

  const skip = task.decision?.kind === "skip" && !task.manuallyRepliedAt;

  const title = archived ? "回复记录" : "评价详情";
  const hasDraft = Boolean(draft.trim());
  const navLocked = Boolean(busy) && busy !== "send";
  return <section className={styles.detail} aria-label={title}>
    <header className={styles.header}>
      {onDismiss && <button className={styles.back} type="button" disabled={navLocked}
        onClick={/** 回到刚才的列表位置。 */ (): void => navigate(onDismiss)}>
        <ArrowLeft size={16} aria-hidden="true" />列表
      </button>}
      <h2>{title}</h2>
      <div className={styles.stepper}>
        {position && count ? <span>{position} / {count}</span> : null}
        <button type="button" aria-label="上一条" disabled={!onPrevious || navLocked}
          onClick={/** 切换前保存当前编辑。 */ (): void => navigate(onPrevious)}>
          <ChevronLeft size={16} aria-hidden="true" />
        </button>
        <button type="button" aria-label="下一条" disabled={!onNext || navLocked}
          onClick={/** 切换前保存当前编辑。 */ (): void => navigate(onNext)}>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
      </div>
    </header>
    <div className={styles.body}>
      <section className={styles.original} aria-label="顾客反馈原文">
        <div className={styles.meta}>
          <ReplyLaunch review={task.review} />
          {task.review.score === null ? <span>无评分</span> :
            <span className={styles.stars} role="img" aria-label={task.review.score + " 星"}>
              {[1, 2, 3, 4, 5].map(/** 保留顾客的实际评分。 */ (n: number): ReactElement =>
                <Star key={n} size={15} aria-hidden="true" fill="currentColor"
                  className={n <= (task.review.score ?? 0) ? styles.rated : undefined} />)}
            </span>}
          <time dateTime={task.review.submitted ?? undefined}>{b2ReviewTime(task.review)}</time>
        </div>
        <blockquote>{task.review.text}</blockquote>
      </section>
      {tip && <div className={styles.warning}><ShieldAlert size={17} aria-hidden="true" /><span>{tip}</span></div>}
      {task.handlingNote && <p className={styles.memo}>
        <strong>{task.handlingStatus === "resolved" ? "已处理" : "备注"}</strong>　{task.handlingNote}
      </p>}
      {conflict && <section className={styles.conflict} aria-label="服务器新版">
        <strong>服务器新版</strong>
        <p className={styles.snapshot}>{(archived ? snapshot : task.draft) || "暂无正文"}</p>
        <div className={styles.actions}>
          <button type="button" className={styles.secondary} disabled={saving || Boolean(busy)}
            onClick={takeServer}>使用服务器新版</button>
          {!archived && <button type="button" className={styles.textButton} disabled={saving || generating || Boolean(busy)}
            onClick={confirmEdit}>保存我的编辑</button>}
        </div>
      </section>}
      {pause && !conflict && <div className={styles.notice + " " + styles.error} role="alert">
        {pause === "reading" ? "正在核对是否已保存…" : pause === "offline" ? "暂时无法读取最新版本，编辑仍可复制。" : "草稿尚未保存，已确认服务器版本未变。"}
        {pause === "offline" && <button type="button" className={styles.textButton}
          onClick={/** 未拿到当前版本前只读不写。 */ (): void => { void readLatest(); }}>重新读取</button>}
        {pause === "retry" && <button type="button" className={styles.textButton} disabled={saving || Boolean(busy)}
          onClick={confirmEdit}>重新保存</button>}
      </div>}
      {(error || (!archived && task.runError)) && !generating && !pause && <div className={styles.notice + " " + styles.error} role="alert">
        <p>{error || task.runError}</p>
        {!archived && task.runError && (retry ? <>
          <p>重试内容为「{retry.label}」</p>
          <button className={styles.textButton} type="button" disabled={disabled || draftDirty || saving}
            onClick={/** 只重放已保存的同一请求。 */ (): void => {
              void send({ action: "retry", requestId: retry.id });
            }}>重试生成</button>
        </> : <>
          <button className={styles.textButton} type="button" disabled={disabled}
            onClick={/** 无可信请求时由商家明确重新发起。 */ (): void => { void send({ action: "draft" }); }}>重新起草</button>
        </>)}
      </div>}

      {notice && <p role="status" className={styles.toast}>{notice}</p>}
      {archived && !conflict ? <section className={styles.archive} aria-label="回复内容">
        <h3>{task.manuallyRepliedAt ? "已回复" : skip ? "无需回复" : "已采用"}</h3>
        {!skip && <p className={styles.snapshot}>{snapshot || "未保留当时的回复正文。"}</p>}
        {task.manuallyRepliedAt && task.decision?.kind === "adopt" && task.decision.draft !== snapshot &&
          <details><summary>查看最初采用的稿件</summary><p className={styles.snapshot}>{task.decision.draft}</p></details>}
      </section> : <section className={styles.draft} aria-label="回复内容">
        <div className={styles.draftHead}>
          <h3>{conflict ? "你的编辑" : "回复草稿"}</h3>
          <small className={styles.sync}>{saving ? "正在保存…" : pause || draftDirty ? "修改已暂存" : draft ? "已自动保存" : ""}</small>
          {!archived && previous && !generating && !pause &&
            <button type="button" className={styles.textButton} disabled={disabled}
              onClick={/** 撤回当前改写，恢复的手稿走正常保存路径。 */ (): void => editDraft(previous)}>
              <Undo2 size={15} aria-hidden="true" />撤销改写
            </button>}
          {hasDraft && <button type="button" title="仅复制回复" className={styles.copy} disabled={copying}
            aria-label={conflict ? "复制我的编辑" : "仅复制回复"}
            onClick={/** 仅复制，不执行审核。 */ (): void => { void copyDraft(); }}>
            <Copy size={16} aria-hidden="true" />
          </button>}
        </div>
        <div className={styles.editor}>
          <textarea aria-label={conflict ? "你的编辑" : "回复草稿"} value={draft} maxLength={4000} rows={4}
            disabled={editingBlocked} readOnly={archived}
            onChange={/** 手改时优先本地输入。 */ (event: ChangeEvent<HTMLTextAreaElement>): void => editDraft(event.target.value)}
            placeholder="直接手写回复，或让 AI 起草…" />
          {!archived && <div className={styles.tools}>
            {generating ? <div className={styles.running} role="status">
              <LoaderCircle size={15} className={styles.spinner} aria-hidden="true" />
              <span>{pollError ? "正在重新读取…" : task.automation && !task.run ? "等待起草…" : hasDraft ? "正在改写…" : "正在起草…"}</span>
              {(task.run || task.automation) && <button type="button" className={styles.secondary} disabled={cancelling || Boolean(pause)}
                onClick={/** 停止后台请求并保留已有输入。 */ (): void => { void cancelRun(); }}>
                <Square size={12} aria-hidden="true" />停止
              </button>}
            </div> : hasDraft ? b2ShortcutSchema.options.map(/** 快捷动作直接使用契约码。 */ (shortcut: B2Shortcut): ReactElement =>
              <button type="button" key={shortcut} disabled={disabled} className={styles.shortcut}
                onClick={/** 以最新手稿发起改写。 */ (): void => { void send({ action: "revise", shortcut }); }}>
                {shortcut === "shorten" ? <Scissors size={14} aria-hidden="true" /> : <RefreshCw size={14} aria-hidden="true" />}
                {shortcutLabels[shortcut]}
              </button>) : !task.runError && !pause && <button type="button" className={styles.shortcut} disabled={disabled}
                onClick={/** 顾客原评即为本次起稿依据。 */ (): void => { void send({ action: "draft" }); }}>
                <Sparkles size={14} aria-hidden="true" />起草回复
              </button>}
            {draft.length > 3500 && <small>{draft.length}/4000</small>}
          </div>}
        </div>
        {!archived && <form className={styles.composer} onSubmit={submit}>
          <Sparkles size={18} aria-hidden="true" />
          <textarea aria-label="补充或修改要求" value={composer}
            onChange={/** 未发送的补充不随快捷修改消失。 */ (event: ChangeEvent<HTMLTextAreaElement>): void => setComposer(event.target.value)}
            maxLength={4000} rows={1} disabled={disabled} placeholder={hasDraft ? "告诉 AI 怎么改…" : "告诉 AI 怎么回…"}
            onKeyDown={/** 中文输入法确认键只用于选字。 */ (event: KeyboardEvent<HTMLTextAreaElement>): void => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                void send({ action: "revise", message: composer.trim() });
              }
            }} />
          <button type="submit" className={styles.send} aria-label="发送修改要求" disabled={disabled || !composer.trim()}>
            <ArrowUp size={19} aria-hidden="true" />
          </button>
        </form>}
      </section>}
      {!archived && !generating && !pause && task.replyNote?.trim() && <p className={styles.replyNote}>{task.replyNote}</p>}
      {hasSupplement && <details className={styles.disclosure}>
        <summary><History size={15} aria-hidden="true" />补充与修改记录<ChevronDown size={15} aria-hidden="true" /></summary>
        <div className={styles.disclosureBody}>
          {task.facts.verifiedFacts && <p>{task.facts.verifiedFacts}</p>}
          {task.facts.completedActions && <p>{task.facts.completedActions}</p>}
          {history.map(/** 仅展示商家自己的输入。 */ (message: B2Message): ReactElement => <div key={message.id}>
            <time dateTime={message.createdAt}>{b2Time(message.createdAt)}</time><p>{message.content}</p>
          </div>)}
        </div>
      </details>}
      <details className={styles.disclosure}>
        <summary><CheckCheck size={15} aria-hidden="true" />实际处理记录<ChevronDown size={15} aria-hidden="true" /></summary>
        <form className={styles.disclosureBody} onSubmit={saveHandling}>
          <label className={styles.field}><span>处理进展</span>
            <select value={handlingStatus} onChange={/** 状态修改明确受已有记录约束。 */ (event: ChangeEvent<HTMLSelectElement>): void => {
              const status = event.target.value;
              if (status === "pending" || status === "in_progress" || status === "resolved") {
                setHandlingEdit({ base: handlingBase, status, note: handlingNote });
              }
            }} disabled={disabled}>
              <option value="pending">待处理</option><option value="in_progress">处理中</option><option value="resolved">已解决（商家登记）</option>
            </select>
          </label>
          <label className={styles.field}><span>处理说明</span>
            <textarea value={handlingNote} required={handlingStatus === "resolved"}
              onChange={/** 处理说明与对客正文分别保存。 */ (event: ChangeEvent<HTMLTextAreaElement>): void =>
                setHandlingEdit({ base: handlingBase, status: handlingStatus, note: event.target.value })}
              maxLength={4000} rows={3} disabled={disabled} placeholder="记录实际处理进展。" />
          </label>
          <div className={styles.actions}>
            <button type="submit" className={styles.secondary}
              disabled={disabled || (handlingStatus === task.handlingStatus && handlingNote === task.handlingNote)}>
              <Save size={14} aria-hidden="true" />保存处理记录</button>
          </div>
        </form>
      </details>
      {!skip && !task.manuallyRepliedAt && <button type="button" className={styles.textButton}
        disabled={disabled || !draft.trim() || (archived && snapshot !== task.draft)} onClick={markReplied}>登记已人工回复</button>}

    </div>
    {onReview && <footer className={styles.decisions}>
      {archived ? <>
        {!task.manuallyRepliedAt && <button type="button" className={styles.secondary} disabled={disabled}
          onClick={/** 保留当前稿件，撤销审核决定。 */ (): void => review("reopen")}>移回待处理</button>}
        {!skip && <button type="button" className={styles.primary} disabled={!snapshot || copying || Boolean(pause)}
          onClick={/** 按原记录复制。 */ (): void => { void copyDraft(); }}>复制回复</button>}
      </> : <>
        <button type="button" className={styles.secondary} disabled={editingBlocked || Boolean(pause)}
          onClick={/** 无稿也允许逐条跳过。 */ (): void => review("skip")}>无需回复</button>
        <button type="button" className={styles.primary} disabled={disabled || !hasDraft}
          onClick={/** 核实后采用当前版本。 */ (): void => review("adopt")}>采用此条</button>
      </>}
    </footer>}
  </section>;
}
