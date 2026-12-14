/** 单条评价直接起草与轻量改写；当前编辑即时可复制，后台串行保存不覆盖新输入。 */
"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { ArrowUp, CheckCheck, ChevronDown, Copy, History, LoaderCircle, MessageCircle, RotateCcw, Save, Sparkles, Square, Star } from "lucide-react";
import { LEGACY_B2_DRAFT_REQUEST, type B2HandlingStatus, type B2Task, type B2TaskPatch } from "@/domain/b2/schema";
import { B2ApiError, b2Request, b2Time } from "./api";
import styles from "./workspace.module.css";

type WithoutRevision<T> = T extends unknown ? Omit<T, "revision"> : never;
type PatchAction = WithoutRevision<B2TaskPatch>;
interface DraftBuffer { base: string; value: string; }
interface TaskEditorProps {
  task: B2Task; onTask: (next: B2Task) => void; autoGenerate?: boolean;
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
  document.body.appendChild(field); field.select(); field.setSelectionRange(0, text.length);
  let copied = false;
  try { copied = document.execCommand("copy"); }
  finally { field.remove(); previous?.focus({ preventScroll: true }); }
  if (!copied) throw new Error("浏览器未允许复制，请选中回复正文后手动复制。");
}

/** 任务切换时独立保存组件状态，旧请求不能写入新任务的编辑框。 */
export function TaskEditor(props: TaskEditorProps) {
  return <TaskEditorSession key={props.task.id} {...props} />;
}

/** 保存、改写与处理记录共享服务器版本；复制不依赖保存或确认成功。 */
function TaskEditorSession({ task, onTask, autoGenerate = false }: TaskEditorProps) {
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
  const draftDirty = draft.trim() !== task.draft;
  const generating = busy === "send" || Boolean(task.run);
  const disabled = Boolean(busy) || Boolean(task.run);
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
    if (!draftDirty || disabled || saveError) return;
    const timer = setTimeout(() => { void enqueue(() => saveDraft(localDraft.current)).catch(() => undefined); }, 650);
    return () => clearTimeout(timer);
  }, [disabled, draft, draftDirty, enqueue, saveDraft, saveError]);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
      const value = localDraft.current;
      writeBuffer(draftKey, current.current.draft, value);
      if (value.trim() !== current.current.draft) void enqueue(() => saveDraft(value)).catch(() => undefined);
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
    if (!autoGenerate || autoStarted.current || task.draft || task.messages.length || task.run || task.runError || localDraft.current.trim()) return;
    autoStarted.current = true;
    void send(INITIAL_MESSAGE);
  }, [autoGenerate, send, task.draft, task.messages.length, task.run, task.runError]);

  async function action(name: string, operation: () => Promise<void>): Promise<void> {
    if (busyRef.current || current.current.run) return;
    busyRef.current = name; setBusy(name); setError(""); setNotice("");
    try { await enqueue(operation); } catch (failure) { await recover(failure); }
    finally { busyRef.current = ""; if (live.current) setBusy(""); }
  }
  async function cancelRun(): Promise<void> {
    if (!current.current.run || cancelling) return;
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
    const value = localDraft.current, needsSave = value.trim() !== current.current.draft;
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
  function editDraft(value: string): void {
    localDraft.current = value; setDraft(value); setSaveError("");
    writeBuffer(draftKey, current.current.draft, value);
  }
  function submit(event: FormEvent): void { event.preventDefault(); void send(composer); }

  return <>
    <header className={styles.taskHead}>
      <div><h2>{task.mode === "rehearsal" ? "评价场景预演" : "反馈回复"}</h2>
        <small>{task.review.pointLabel || task.review.shopName} · {b2Time(task.createdAt)}</small>
      </div>
      <div className={styles.taskHeadActions}>
        {task.mode === "rehearsal" && <span className={styles.status} data-tone="blue">模拟</span>}
        {task.manuallyRepliedAt && <span className={styles.status} data-tone="green">已登记人工回复</span>}
        {task.handlingStatus !== "pending" && <span className={styles.status} data-tone={task.handlingStatus === "resolved" ? "green" : "blue"}>
          {task.handlingStatus === "resolved" ? "已登记解决" : "处理中"}
        </span>}
      </div>
    </header>
    <div className={styles.scroll}>
      <div className={styles.inner}>
        <section className={styles.original} aria-label={task.mode === "rehearsal" ? "模拟评价原文" : "顾客反馈原文"}>
          <div className={styles.originalHead}>
            <strong>{task.review.sourceLabel}</strong>
            <div className={styles.rowMeta}>
              {task.review.score !== null && <span className={styles.rating}><Star size={13} aria-hidden />{task.review.score} 星</span>}
              {task.review.submitted && <time dateTime={task.review.submitted}>{b2Time(task.review.submitted)}</time>}
            </div>
          </div>
          <blockquote>{task.review.text}</blockquote>
          <div className={styles.originalFoot}>
            {task.mode === "rehearsal" ? "预演材料 · 不计入真实反馈与经营统计" : "仅门店内部查看"}
            {task.review.itemName ? " · " + task.review.itemName : ""}
          </div>
        </section>

        <section className={styles.draft} aria-labelledby={"draft-heading-" + task.id}>
          <div className={styles.draftHead}>
            <h3 id={"draft-heading-" + task.id}><MessageCircle size={16} aria-hidden />回复草稿</h3>
            <small>{generating ? (draft ? "正在改写…" : "正在起草…") : saving ? "正在保存…" : saveError ? "修改已暂存" : draftDirty ? "修改已暂存" : draft ? "已自动保存" : "生成后可直接编辑、复制"}</small>
          </div>
          <textarea aria-label="回复草稿" value={draft} maxLength={4000} rows={3} disabled={generating || Boolean(busy)}
            onChange={event => editDraft(event.target.value)} placeholder={generating ? "正在根据这条评价起草回复…" : "可以直接填写回复，也可以交给 AI 起草。"} />
          <div className={styles.draftFoot}>
            <span className={styles.draftNote}>可直接编辑</span>
            <div className={styles.actions}>
              {previousVersion !== null && <button type="button" className={styles.textButton} disabled={disabled}
                onClick={() => { editDraft(previousVersion); setPreviousVersion(null); }}><RotateCcw size={13} aria-hidden />撤销改写</button>}
              {!draft.trim() && <button type="button" className={styles.secondary} disabled={disabled}
                onClick={() => { void send(INITIAL_MESSAGE); }}><Sparkles size={14} aria-hidden />生成回复</button>}
              <button type="button" className={styles.primary} disabled={!draft.trim() || copying} onClick={() => { void copyDraft(); }}>
                <Copy size={14} aria-hidden />复制回复
              </button>
            </div>
          </div>
        </section>

        {!generating && task.replyNote?.trim() && <p className={styles.replyNote}>{task.replyNote}</p>}

        {saveError && <div className={styles.notice + " " + styles.error} role="alert">
          草稿暂未同步，当前文字仍可复制。
          <button type="button" className={styles.textButton} disabled={disabled || saving}
            onClick={() => { setSaveError(""); void enqueue(() => saveDraft(localDraft.current)).catch(() => undefined); }}>重新保存</button>
        </div>}
        {(error || task.runError) && !generating && <div className={styles.notice + " " + styles.error} role="alert">
          <p>{error || task.runError}</p>
          {task.runError && <button className={styles.textButton} type="button" disabled={disabled}
            onClick={() => { void send("请重试上一条尚未完成的回复请求，沿用已有资料和当前草稿。"); }}>重试生成</button>}
        </div>}
        {notice && <p role="status" className={styles.toast}>{notice}</p>}
        {generating && <div className={styles.running} role="status"><LoaderCircle size={15} className={styles.spinner} aria-hidden />
          <span>{pollError ? "连接暂时中断，正在重新读取任务…" : draft ? "正在调整回复…" : "正在起草回复…"}</span>
          {task.run && <button type="button" className={styles.textButton} disabled={cancelling} onClick={() => { void cancelRun(); }}><Square size={11} aria-hidden />停止</button>}
        </div>}

        {hasSupplement && <details className={styles.disclosure}>
          <summary><History size={15} aria-hidden />补充与修改记录<ChevronDown size={15} aria-hidden /></summary>
          <div className={styles.disclosureBody}>
            {task.facts.verifiedFacts && <p className={styles.supplementText}>{task.facts.verifiedFacts}</p>}
            {task.facts.completedActions && <p className={styles.supplementText}>{task.facts.completedActions}</p>}
            {history.map(message => <div className={styles.historyEntry} key={message.id}>
              <time dateTime={message.createdAt}>{b2Time(message.createdAt)}</time><p>{message.content}</p>
            </div>)}
          </div>
        </details>}

        <details className={styles.disclosure}>
          <summary><CheckCheck size={15} aria-hidden />{task.mode === "rehearsal" ? "预演处理记录" : "实际处理记录"}<ChevronDown size={15} aria-hidden /></summary>
          <form className={styles.disclosureBody} onSubmit={event => {
            event.preventDefault(); void action("handling", async () => {
              await saveDraft(localDraft.current);
              await patch({ action: "set_handling", handlingStatus, handlingNote }); setNotice("处理记录已保存。");
            });
          }}>
            <p>按实际进展登记。复制草稿后仍由你决定如何使用。</p>
            <label className={styles.field}><span>处理进展</span>
              <select value={handlingStatus} onChange={event => setHandlingEdit({ base: handlingBase, status: event.target.value as B2HandlingStatus, note: handlingNote })} disabled={disabled}>
                <option value="pending">待处理</option><option value="in_progress">处理中</option><option value="resolved">已解决（商家登记）</option>
              </select>
            </label>
            <label className={styles.field}><span>处理说明</span>
              <textarea value={handlingNote} onChange={event => setHandlingEdit({ base: handlingBase, status: handlingStatus, note: event.target.value })} maxLength={4000} rows={3} disabled={disabled} placeholder="记录实际处理进展。" />
            </label>
            <div className={styles.formActions}>
              {task.mode === "feedback" && <button type="button" className={styles.secondary}
                disabled={disabled || !draft.trim() || Boolean(task.manuallyRepliedAt)}
                onClick={() => { void action("replied", async () => {
                  const next = await saveDraft(localDraft.current);
                  await patch({ action: "mark_replied", draftVersion: next.draftVersion }); setNotice("已登记人工回复。");
                }); }}>{task.manuallyRepliedAt ? "已登记人工回复" : "登记已人工回复"}</button>}
              <button type="submit" className={styles.secondary} disabled={disabled || (handlingStatus === task.handlingStatus && handlingNote === task.handlingNote)}><Save size={14} aria-hidden />保存处理记录</button>
            </div>
          </form>
        </details>
      </div>
    </div>

    <div className={styles.composerWrap}>
      {draft.trim() && <div className={styles.quickActions} aria-label="快捷修改要求">
        {["简短一些", "换个说法"].map(text => <button key={text} type="button" disabled={disabled}
          onClick={() => { void send(text); }}>{text}</button>)}
      </div>}
      <form className={styles.composer} onSubmit={submit}>
        <textarea aria-label="补充或修改要求" value={composer} onChange={event => setComposer(event.target.value)}
          maxLength={4000} rows={2} disabled={disabled}
          placeholder="补充情况或告诉我怎么改（可选）"
          onKeyDown={event => { if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); void send(composer); } }} />
        <div className={styles.composerTools}>
          <span>Enter 发送 · Shift + Enter 换行</span>
          <button type="submit" className={styles.send} aria-label="发送修改要求" disabled={disabled || !composer.trim()}>
            {busy === "send" ? <LoaderCircle size={17} className={styles.spinner} aria-hidden /> : <ArrowUp size={18} aria-hidden />}
          </button>
        </div>
      </form>
    </div>
  </>;
}
