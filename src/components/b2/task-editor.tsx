/** 单条评价直接起草与轻量改写；当前编辑即时可复制，后台串行保存不覆盖新输入。 */
"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { ArrowUp, CheckCheck, ChevronDown, Copy, History, LoaderCircle, MessageCircle, RotateCcw, Save, Sparkles, Square, Star } from "lucide-react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { LEGACY_B2_DRAFT_REQUEST, b2ReviewFlag, type B2ReviewInput, type B2HandlingStatus, type B2Task, type B2TaskPatch } from "@/domain/b2/schema";
import { B2ApiError, b2Request, b2Time } from "./api";
import styles from "./workspace.module.css";

type WithoutRevision<T> = T extends unknown ? Omit<T, "revision"> : never;
type PatchAction = WithoutRevision<B2TaskPatch>;
interface DraftBuffer { base: string; value: string; }
/** 回执由列表同步，单条审核必须先取得最新已保存版本。 */
interface TaskEditorProps {
  task: B2Task; onTask: (next: B2Task) => void; autoGenerate?: boolean;
  onDismiss?: () => void;
  onReview?: (action: B2ReviewInput["action"], current: B2Task) => Promise<void>;
}
const INITIAL_MESSAGE = "请根据这条评价直接写一段自然、可使用的商家回复。已有信息足够回应的部分先完整写好，不需要补充原因或处理记录。";

/** 浏览器暂存只保存当前标签页的编辑，服务器仍是正式任务记录。 */
function readBuffer(key: string, base: string): string {
  if (typeof window === "undefined") return base;
  try {
    const value = JSON.parse(sessionStorage.getItem(key) || "null") as DraftBuffer | null;
    return value && value.base === base && typeof value.value === "string" ? value.value : base;
  } catch { return base; }
}
/** 仅保留相对服务器原稿仍存在变化的正文。 */
function writeBuffer(key: string, base: string, value: string): void {
  try {
    if (value === base) sessionStorage.removeItem(key);
    else sessionStorage.setItem(key, JSON.stringify({ base, value }));
  } catch { /* 浏览器禁用存储时仍保留当前组件的编辑内容。 */ }
}
/** 非 HTTPS 局域网也可复制；剪贴板写入始终先于任何网络请求。 */
async function copyText(text: string): Promise<void> {
  if (window.isSecureContext && navigator.clipboard?.writeText) {
    try { await navigator.clipboard.writeText(text); return; } catch { /* 继续尝试用户手势下的本地复制。 */ }
  }
  const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = text; field.readOnly = true; field.setAttribute("aria-hidden", "true");
  field.style.cssText = "position:fixed;top:0;left:-9999px;opacity:0;font-size:16px";
  (previous?.closest("dialog") ?? document.body).appendChild(field); field.select(); field.setSelectionRange(0, text.length);
  let copied = false;
  try { copied = document.execCommand("copy"); }
  finally { field.remove(); previous?.focus({ preventScroll: true }); }
  if (!copied) throw new Error("浏览器未允许复制，请选中回复正文后手动复制。");
}

/** 任务切换时独立保存组件状态，旧请求不能写入新任务的编辑框。 */
export function TaskEditor(props: TaskEditorProps): ReactElement {
  return <TaskEditorSession key={props.task.id} {...props} />;
}

/** 保存、改写与处理记录共享服务器版本；复制不依赖保存或确认成功。 */
function TaskEditorSession({ task, onTask, autoGenerate = false, onDismiss, onReview }: TaskEditorProps): ReactElement {
  const endpoint = "/api/b2/tasks/" + encodeURIComponent(task.id);
  const draftKey = "b2:unsaved-draft:" + task.id;
  const [draft, setDraft] = useState(() => readBuffer(draftKey, task.draft));
  const [composer, setComposer] = useState("");
  const [previousVersion, setPreviousVersion] = useState<string | null>(null);
  const handlingBase = JSON.stringify([task.handlingStatus, task.handlingNote]);
  const [handlingEdit, setHandlingEdit] = useState<{ base: string; status: B2HandlingStatus; note: string } | null>(null);
  const handlingStatus = handlingEdit?.base === handlingBase ? handlingEdit.status : task.handlingStatus;
  const handlingNote = handlingEdit?.base === handlingBase ? handlingEdit.note : task.handlingNote;
  const [busy, setBusy] = useState(""), [cancelling, setCancelling] = useState(false);
  const [saving, setSaving] = useState(false), [copying, setCopying] = useState(false);
  const [error, setError] = useState(""), [notice, setNotice] = useState("");
  const [saveError, setSaveError] = useState(""), [pollError, setPollError] = useState("");
  const current = useRef(task), localDraft = useRef(draft), live = useRef(true);
  const busyRef = useRef(""), copyingRef = useRef(false), autoStarted = useRef(false);
  const writes = useRef<Promise<unknown>>(Promise.resolve());
  const messageRequest = useRef<AbortController | null>(null);
  const archived = Boolean(task.manuallyRepliedAt || task.decision);
  const snapshot = task.repliedDraft || task.decision?.draft || task.draft;
  const flag = archived ? "" : b2ReviewFlag({ ...task, draft });
  const draftDirty = !archived && draft.trim() !== task.draft;
  const generating = busy === "send" || Boolean(task.run || task.automation);
  const disabled = Boolean(busy) || generating;
  const editingBlocked = Boolean(busy) || Boolean(task.run && !task.automation);
  const history = task.messages.filter(message => message.role === "user" &&
    message.content !== INITIAL_MESSAGE && message.content !== LEGACY_B2_DRAFT_REQUEST);
  const hasSupplement = history.length > 0 || Boolean(task.facts.verifiedFacts || task.facts.completedActions);

  /** 保存回执只推进服务端基线；只有无人编辑的正文才接收新生成结果。 */
  const accept = useCallback((next: B2Task, preserveDraft = false, notify = true): void => {
    const previous = current.current;
    if (next.id !== previous.id || next.revision < previous.revision) return;
    current.current = next;
    if (!live.current) return;
    if (!preserveDraft && next.draft !== previous.draft && localDraft.current.trim() === previous.draft) {
      if (previous.draft && (busyRef.current === "send" || previous.run)) setPreviousVersion(previous.draft);
      localDraft.current = next.draft; setDraft(next.draft);
    }
    if (notify) onTask(next);
  }, [onTask]);

  useEffect(() => { accept(task, false, false); }, [accept, task]);
  useEffect(() => { writeBuffer(draftKey, task.draft, draft); }, [draftKey, task.draft, draft]);

  /** 同一编辑器的修改按顺序提交，避免自动保存与按钮操作争抢同一版本。 */
  const enqueue = useCallback(<T,>(operation: () => Promise<T>): Promise<T> => {
    const result = writes.current.then(operation, operation);
    writes.current = result.catch(() => undefined);
    return result;
  }, []);
  const patch = useCallback(async (action: PatchAction): Promise<B2Task> => {
    try {
      const body = await b2Request<{ task: B2Task }>(endpoint, {
        method: "PATCH", body: JSON.stringify({ ...action, revision: current.current.revision }),
      });
      accept(body.task, action.action === "save_draft");
      return body.task;
    } catch (failure) {
      if (failure instanceof B2ApiError && failure.task) accept(failure.task, action.action === "save_draft");
      throw failure;
    }
  }, [accept, endpoint]);
  const saveDraft = useCallback(async (value: string): Promise<B2Task> => {
    if (value.trim() === current.current.draft) return current.current;
    if (live.current) { setSaving(true); setSaveError(""); }
    try { return await patch({ action: "save_draft", draft: value }); }
    catch (failure) {
      if (live.current) setSaveError(failure instanceof Error ? failure.message : "暂时无法同步草稿。");
      throw failure;
    } finally { if (live.current) setSaving(false); }
  }, [patch]);
  const recover = useCallback(async (failure: unknown): Promise<void> => {
    if (failure instanceof B2ApiError && failure.task) accept(failure.task, true);
    else {
      try { accept((await b2Request<{ task: B2Task }>(endpoint)).task); } catch { /* 保留现有任务与编辑。 */ }
    }
    if (live.current) setError(failure instanceof Error ? failure.message : "操作未完成，请重试。");
  }, [accept, endpoint]);

  /** 停止输入后自动保存；切换前同步暂存，迟到回执不能覆盖下一条任务。 */
  useEffect(() => {
    if (!draftDirty || editingBlocked || saveError) return;
    const timer = setTimeout(() => { void enqueue(() => saveDraft(localDraft.current)).catch(() => undefined); }, 650);
    return () => clearTimeout(timer);
  }, [editingBlocked, draft, draftDirty, enqueue, saveDraft, saveError]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      const value = localDraft.current;
      writeBuffer(draftKey, current.current.draft, value);
      if (!current.current.decision && !current.current.manuallyRepliedAt && value.trim() !== current.current.draft) void enqueue(() => saveDraft(value)).catch(() => undefined);
    };
  }, [draftKey, enqueue, saveDraft]);

  /** 轮询持久状态，刷新页面或请求中断后仍能观察原来的生成。 */
  useEffect(() => {
    if (!generating) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll(): Promise<void> {
      try {
        const body = await b2Request<{ task: B2Task }>(endpoint, { signal: controller.signal });
        if (!controller.signal.aborted) { accept(body.task); setPollError(""); }
      } catch (failure) {
        if (!controller.signal.aborted) setPollError(failure instanceof Error ? failure.message : "连接暂时中断，正在重新读取任务。");
      } finally { if (!controller.signal.aborted) timer = setTimeout(() => { void poll(); }, 1800); }
    }
    timer = setTimeout(() => { void poll(); }, 700);
    return () => { controller.abort(); clearTimeout(timer); };
  }, [accept, endpoint, generating]);

  const send = useCallback(async (message: string): Promise<void> => {
    if (!message.trim() || busyRef.current || current.current.run) return;
    busyRef.current = "send"; setBusy("send"); setError(""); setNotice(""); setPollError("");
    try {
      const next = await enqueue(() => saveDraft(localDraft.current));
      if (!live.current) return;
      setComposer("");
      const controller = new AbortController();
      messageRequest.current = controller;
      try {
        const body = await b2Request<{ task: B2Task }>(endpoint + "/messages", {
          method: "POST", signal: controller.signal,
          body: JSON.stringify({ revision: next.revision, message: message.trim() }),
        });
        if (!controller.signal.aborted) accept(body.task);
      } catch (failure) {
        if (controller.signal.aborted) return;
        if (live.current && message !== INITIAL_MESSAGE) setComposer(message);
        throw failure;
      } finally {
        if (messageRequest.current === controller) messageRequest.current = null;
      }
    } catch (failure) { await recover(failure); }
    finally { busyRef.current = ""; if (live.current) setBusy(""); }
  }, [accept, endpoint, enqueue, recover, saveDraft]);

  /** 仅新建入口主动起草；恢复历史、刷新和失败重试都不会自动再生成。 */
  useEffect(() => {
    if (archived || task.automation || !autoGenerate || autoStarted.current || task.draft || task.messages.length || task.run || task.runError || localDraft.current.trim()) return;
    autoStarted.current = true;
    void send(INITIAL_MESSAGE);
  }, [archived, autoGenerate, send, task.automation, task.draft, task.messages.length, task.run, task.runError]);

  /** 串行执行处理进展和审核操作，失败时保留编辑内容。 */
  async function action(name: string, operation: () => Promise<void>): Promise<void> {
    if (busyRef.current || (current.current.run && !(current.current.automation && (name === "save" || name === "skip")))) return;
    busyRef.current = name; setBusy(name); setError(""); setNotice("");
    try { await enqueue(operation); } catch (failure) { await recover(failure); }
    finally { busyRef.current = ""; if (live.current) setBusy(""); }
  }
  /** 等待自动起草和已在执行的任务均可取消。 */
  async function cancelRun(): Promise<void> {
    if ((!current.current.run && !current.current.automation) || cancelling) return;
    setCancelling(true); setError("");
    try {
      await enqueue(() => patch({ action: "cancel_run" }));
      messageRequest.current?.abort();
      if (live.current) setNotice("已停止本次生成，现有草稿已保留。");
    } catch (failure) { await recover(failure); }
    finally { if (live.current) setCancelling(false); }
  }

  /** 本地复制完成后再保存同一份正文；后续输入和新版草稿均不会被回执覆盖。 */
  async function copyDraft(): Promise<void> {
    const value = archived ? snapshot : localDraft.current, needsSave = !archived && value.trim() !== current.current.draft;
    if (!value.trim() || copyingRef.current) return;
    copyingRef.current = true; setCopying(true); setError("");
    try {
      await copyText(value);
      if (live.current) setNotice("已复制回复");
      void enqueue(async () => {
        // 剪贴板授权可能耗时；继续输入后不能为登记旧快照而回写旧正文。
        if (!live.current || (needsSave && localDraft.current !== value)) return;
        if (needsSave) await saveDraft(value);
        // 生成可能已经完成；不能把复制旧稿登记为复制了新稿。
        if (current.current.draft !== value.trim()) return;
        try { await patch({ action: "copied", draftVersion: current.current.draftVersion }); }
        catch (failure) {
          // 复制不改变正文，同文版本冲突可使用最新状态补记一次。
          if (!(failure instanceof B2ApiError && failure.status === 409)) throw failure;
          const latest = failure.task ?? (await b2Request<{ task: B2Task }>(endpoint)).task;
          accept(latest);
          if (current.current.draft !== value.trim()) return;
          await patch({ action: "copied", draftVersion: current.current.draftVersion });
        }
      }).catch(() => { if (live.current) setNotice("已复制回复，保存记录暂未同步。"); });
    } catch (failure) {
      if (live.current) setError(failure instanceof Error ? failure.message : "复制未完成，请手动复制正文。");
    } finally { copyingRef.current = false; if (live.current) setCopying(false); }
  }
  /** 当前输入立即写入浏览器暂存。 */
  function editDraft(value: string): void {
    localDraft.current = value; setDraft(value); setSaveError("");
    writeBuffer(draftKey, current.current.draft, value);
  }
  /** 发送补充说明或改写请求。 */
  function submit(event: FormEvent): void { event.preventDefault(); void send(composer); }

  /** 审核前等待手改稿落库，并以服务端实际回执作为本次审核依据。 */
  function review(choice: B2ReviewInput["action"]): void {
    if (!onReview || (choice === "skip" ? editingBlocked : disabled)) return;
    void action(choice, /** 移回时不重写历史快照。 */ async (): Promise<void> => {
      const next = archived ? current.current : await saveDraft(localDraft.current);
      await onReview(choice, next);
    });
  }

  /** 关闭抽屉时同步尚在防抖窗口内的编辑；失败时留在当前任务供重试。 */
  function close(): void {
    if (!onDismiss) return;
    if (!draftDirty && !saving) { onDismiss(); return; }
    void action("save", /** 编辑完毕才离开，防止列表展示旧版本。 */ async (): Promise<void> => {
      await saveDraft(localDraft.current);
      onDismiss();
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
      if (!archived) await saveDraft(localDraft.current);
      await patch({ action: "set_handling", handlingStatus, handlingNote });
      setNotice("处理记录已保存。");
    });
  }

  /** 只有人工登记才记录实际回复的时间和正文。 */
  function markReplied(): void {
    void action("replied", /** 使用实际保存过的回复版本。 */ async (): Promise<void> => {
      const next = archived ? current.current : await saveDraft(localDraft.current);
      await patch({ action: "mark_replied", draftVersion: next.draftVersion });
      setNotice("已登记人工回复。");
    });
  }

  const skip = task.decision?.kind === "skip" && !task.manuallyRepliedAt;
  const content = <>
    <section className={styles.original} aria-label="顾客反馈原文">
      <div className={styles.meta}>
        {task.review.score !== null && <span className={styles.rating}><Star size={13} aria-hidden="true" />{task.review.score} 星</span>}
        <span>{task.review.pointLabel || task.review.shopName}</span>
        {task.review.itemName && <span>{task.review.itemName}</span>}
        {task.review.submitted && <time dateTime={task.review.submitted}>{b2Time(task.review.submitted)}</time>}
        {flag && <span className={styles.flag}>{flag}</span>}
        {archived && <span className={styles.done}>{task.manuallyRepliedAt ? "已人工回复" : skip ? "无需回复" : "已采纳"}</span>}
        {task.handlingStatus !== "pending" && <span>{task.handlingStatus === "resolved" ? "已登记解决" : "处理中"}</span>}
      </div>
      <blockquote>{task.review.text}</blockquote>
    </section>
    {!skip && <section className={styles.draft} aria-label="回复内容">
      <div className={styles.draftHead}>
        <h3><MessageCircle size={16} aria-hidden="true" />{archived ? "回复记录" : "回复草稿"}</h3>
        <small>{archived ? b2Time(task.manuallyRepliedAt ?? task.decision?.at ?? null) : saving ? "正在保存…" :
          saveError || draftDirty ? "修改已暂存" : draft ? "已自动保存" : ""}</small>
      </div>
      {archived ? <p className={styles.snapshot}>{snapshot}</p> :
        <textarea aria-label="回复草稿" value={draft} maxLength={4000} rows={4} disabled={editingBlocked}
          onChange={/** 手改稿优先于自动起草。 */ (event): void => editDraft(event.target.value)}
          placeholder={generating ? "正在起草，可直接手写回复" : "填写回复，或使用 AI 起草"} />}
      <div className={styles.actions}>
        {!archived && previousVersion !== null && <button type="button" className={styles.textButton} disabled={disabled}
          onClick={/** 撤回上一次模型改写。 */ (): void => { editDraft(previousVersion); setPreviousVersion(null); }}>
          <RotateCcw size={13} aria-hidden="true" />撤销改写</button>}
        {!archived && !draft.trim() && !task.runError && !generating && <button type="button" className={styles.secondary}
          disabled={disabled} onClick={/** 商家主动开始起草。 */ (): void => { void send(INITIAL_MESSAGE); }}>
          <Sparkles size={14} aria-hidden="true" />生成回复</button>}
        {!archived && onDismiss && <button type="button" className={styles.textButton} disabled={disabled || !draft.trim()}
          onClick={close}>保存修改</button>}
        <button type="button" className={styles.secondary} disabled={!(archived ? snapshot : draft.trim()) || copying}
          onClick={/** 剪贴板操作独立于审核。 */ (): void => { void copyDraft(); }}>
          <Copy size={14} aria-hidden="true" />复制回复</button>
      </div>
    </section>}
    {!archived && !generating && task.replyNote?.trim() && <p className={styles.replyNote}>{task.replyNote}</p>}
    {saveError && <div className={styles.notice + " " + styles.error} role="alert">
      草稿暂未同步，当前文字仍可复制。
      <button type="button" className={styles.textButton} disabled={disabled || saving}
        onClick={/** 不用旧的失败请求覆盖最新输入。 */ (): void => {
          setSaveError("");
          void enqueue(/** 保存当前文本。 */ (): Promise<B2Task> => saveDraft(localDraft.current))
            .catch(/** 错误交由保存提示展示。 */ (): void => undefined);
        }}>重新保存</button>
    </div>}
    {(error || (!archived && task.runError)) && !generating && <div className={styles.notice + " " + styles.error} role="alert">
      <p>{error || task.runError}</p>
      {!archived && task.runError && <button className={styles.textButton} type="button" disabled={disabled}
        onClick={/** 主动重试保留原始要求。 */ (): void => {
          void send("请重试上一条尚未完成的回复请求，沿用已有资料和当前草稿。");
        }}>重试生成</button>}
    </div>}
    {notice && <p role="status" className={styles.toast}>{notice}</p>}
    {generating && <div className={styles.running} role="status"><LoaderCircle size={15} className={styles.spinner} aria-hidden="true" />
      <span>{pollError ? "连接暂时中断，正在重新读取任务…" : task.automation && !task.run ? "等待起草…" :
        draft ? "正在调整回复…" : "正在起草回复…"}</span>
      {(task.run || task.automation) && <button type="button" className={styles.textButton} disabled={cancelling}
        onClick={/** 停止后台请求并保留已有输入。 */ (): void => { void cancelRun(); }}><Square size={11} aria-hidden="true" />停止</button>}
    </div>}
    {!archived && <div>
      {draft.trim() && <div className={styles.quickActions} aria-label="快捷修改要求">
        {["简短一些", "换个说法"].map(/** 立即发送快捷要求。 */ (text): ReactElement =>
          <button key={text} type="button" disabled={disabled}
            onClick={/** 复用完整改写流程。 */ (): void => { void send(text); }}>{text}</button>)}
      </div>}
      <form className={styles.composer} onSubmit={submit}>
        <textarea aria-label="补充或修改要求" value={composer}
          onChange={/** 记录未发送的改写要求。 */ (event): void => setComposer(event.target.value)}
          maxLength={4000} rows={2} disabled={disabled} placeholder="补充情况或告诉我怎么改"
          onKeyDown={/** 中文输入法候选确认键不触发提交。 */ (event): void => {
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
              event.preventDefault();
              void send(composer);
            }
          }} />
        <button type="submit" className={styles.send} aria-label="发送修改要求" disabled={disabled || !composer.trim()}>
          <ArrowUp size={18} aria-hidden="true" />
        </button>
      </form>
    </div>}
    {hasSupplement && <details className={styles.disclosure}>
      <summary><History size={15} aria-hidden="true" />补充与修改记录<ChevronDown size={15} aria-hidden="true" /></summary>
      <div className={styles.disclosureBody}>
        {task.facts.verifiedFacts && <p>{task.facts.verifiedFacts}</p>}
        {task.facts.completedActions && <p>{task.facts.completedActions}</p>}
        {history.map(/** 仅展示商家自己的输入。 */ (message): ReactElement => <div key={message.id}>
          <time dateTime={message.createdAt}>{b2Time(message.createdAt)}</time><p>{message.content}</p>
        </div>)}
      </div>
    </details>}
    <details className={styles.disclosure}>
      <summary><CheckCheck size={15} aria-hidden="true" />实际处理记录<ChevronDown size={15} aria-hidden="true" /></summary>
      <form className={styles.disclosureBody} onSubmit={saveHandling}>
        <label className={styles.field}><span>处理进展</span>
          <select value={handlingStatus} onChange={/** 状态修改明确受已有记录约束。 */ (event): void => {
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
            onChange={/** 处理说明与对客正文分别保存。 */ (event): void =>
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
  </>;

  if (!onDismiss) return content;
  const controls = !task.manuallyRepliedAt && <div className={styles.decisions}>
    {archived ? <button type="button" className={styles.secondary} disabled={disabled}
      onClick={/** 将历史决定恢复为待确认。 */ (): void => review("reopen")}>移回待确认</button> : <>
      <button type="button" className={styles.secondary} disabled={editingBlocked}
        onClick={/** 无稿也允许单条跳过。 */ (): void => review("skip")}>无需回复</button>
      <button type="button" className={styles.primary} disabled={disabled || !draft.trim()}
        onClick={/** 核实敏感内容后仅单条采用。 */ (): void => review("adopt")}>采用此条</button>
    </>}
  </div>;
  return <EditorDrawer title="反馈详情" closeLabel="关闭反馈详情" onDismiss={close} dirty={draftDirty}
    locked={Boolean(busy) && busy !== "send"} footer={controls}>{content}</EditorDrawer>;
}
