/** B2 商家回复工作区：任务列表、场景预演与同一条反馈的持续修订。 */
"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, FlaskConical, Inbox, List, LoaderCircle, MessageCircle, Plus, RefreshCw, Settings2, Star, Store } from "lucide-react";
import type { B2CreateTaskInput, B2Mode, B2Review, B2ShopOption, B2Task, B2Workspace as WorkspaceData } from "@/domain/b2/schema";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { b2Request, b2Time } from "./api";
import { PreferencesDialog } from "./preferences-dialog";
import { RehearsalForm } from "./rehearsal-form";
import { TaskEditor } from "./task-editor";
import styles from "./workspace.module.css";

interface WorkspaceProps {
  canViewFeedback?: boolean;
  shop: B2ShopOption; shops: B2ShopOption[]; initialTaskId?: string; initialFeedbackId?: string; initialMode: B2Mode;
}
type ListFilter = "all" | "pending" | "draft" | "resolved";
interface QueueEntry { review: B2Review; task?: B2Task; }

/** 任务状态用于选择要继续处理的事项，不把生成或复制当成已经解决。 */
function TaskStatus({ task }: { task?: B2Task }) {
  if (task?.run) return <span className={styles.status} data-tone="blue">正在生成</span>;
  if (task?.handlingStatus === "resolved") return <span className={styles.status} data-tone="green">已登记解决</span>;
  if (task?.manuallyRepliedAt) return <span className={styles.status} data-tone="green">已人工回复</span>;
  if (task?.draft) return <span className={styles.status} data-tone="blue">已有草稿</span>;
  return <span className={styles.status}>待处理</span>;
}

/** 沿用外层工作台导航；页内列表在窄屏可展开，正文保留完整可读宽度。 */
export function B2Workspace({ shop, shops, initialTaskId, initialFeedbackId, initialMode, canViewFeedback = true }: WorkspaceProps) {
  const router = useRouter();
  const [data, setData] = useState<WorkspaceData | null>(null);
  const [task, setTask] = useState<B2Task | null>(null);
  const [autoGenerateId, setAutoGenerateId] = useState<string | null>(null);
  const [mode, setMode] = useState<B2Mode>(initialMode);
  const [filter, setFilter] = useState<ListFilter>("all");
  const [newScenario, setNewScenario] = useState(initialMode === "rehearsal" && !initialTaskId);
  const [listVisible, setListVisible] = useState(!initialTaskId && !initialFeedbackId && initialMode === "feedback");
  const [loading, setLoading] = useState(true), [opening, setOpening] = useState(false), [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState(""), [preferencesOpen, setPreferencesOpen] = useState(false);
  const activeId = useRef<string | null>(null), navigation = useRef(0), live = useRef(true);
  const initial = useRef({ taskId: initialTaskId, feedbackId: initialFeedbackId, mode: initialMode });
  const workspaceEndpoint = "/api/b2/workspace?shop=" + encodeURIComponent(shop.id);

  const upsert = useCallback((next: B2Task): void => {
    if (!live.current || next.shopId !== shop.id) return;
    setData(previous => {
      if (!previous) return previous;
      const old = previous.tasks.find(item => item.id === next.id);
      if (old && old.revision > next.revision) return previous;
      const tasks = [next, ...previous.tasks.filter(item => item.id !== next.id)].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      return { ...previous, tasks };
    });
    if (activeId.current === next.id) setTask(previous => previous && previous.id === next.id && previous.revision > next.revision ? previous : next);
  }, [shop.id]);

  function updateAddress(next: B2Task | null, selectedMode: B2Mode): void {
    const query = new URLSearchParams({ shop: shop.id });
    if (next) query.set("task", next.id);
    else if (selectedMode === "rehearsal") query.set("mode", selectedMode);
    window.history.replaceState(window.history.state, "", "/agents/review-reply?" + query);
  }
  function showTask(next: B2Task, generate = false): void {
    setAutoGenerateId(generate ? next.id : null);
    activeId.current = next.id; setTask(next); upsert(next); setMode(next.mode);
    setNewScenario(false); setListVisible(false); updateAddress(next, next.mode);
  }

  useEffect(() => {
    live.current = true;
    const controller = new AbortController(), epoch = ++navigation.current;
    async function load(): Promise<void> {
      try {
        const result = await b2Request<WorkspaceData>(workspaceEndpoint, { signal: controller.signal });
        if (controller.signal.aborted || epoch !== navigation.current) return;
        setData(result);
        const selected = initial.current;
        let next: B2Task | null = null;
        if (selected.taskId) next = (await b2Request<{ task: B2Task }>("/api/b2/tasks/" + encodeURIComponent(selected.taskId), { signal: controller.signal })).task;
        else if (selected.feedbackId) next = (await b2Request<{ task: B2Task }>("/api/b2/tasks", {
          method: "POST", signal: controller.signal,
          body: JSON.stringify({ shopId: shop.id, mode: "feedback", feedbackId: selected.feedbackId }),
        })).task;
        if (controller.signal.aborted || epoch !== navigation.current) return;
        if (next) {
          if (next.shopId !== shop.id) throw new Error("该回复任务不属于当前门店，请从对应门店打开。");
          setAutoGenerateId(selected.feedbackId ? next.id : null);
          activeId.current = next.id; setTask(next); setMode(next.mode); setNewScenario(false); setListVisible(false);
          upsert(next);
          const query = new URLSearchParams({ shop: shop.id, task: next.id });
          window.history.replaceState(window.history.state, "", "/agents/review-reply?" + query);
        }
      } catch (failure) {
        if (!controller.signal.aborted && live.current) setError(failure instanceof Error ? failure.message : "暂时无法读取反馈。");
      } finally { if (!controller.signal.aborted && live.current) setLoading(false); }
    }
    void load();
    return () => { live.current = false; controller.abort(); };
  }, [shop.id, upsert, workspaceEndpoint]);

  async function refresh(): Promise<void> {
    setRefreshing(true); setError("");
    try {
      const result = await b2Request<WorkspaceData>(workspaceEndpoint);
      if (!live.current) return;
      setData(previous => {
        if (!previous) return result;
        return { ...result, tasks: result.tasks.map(item => {
          const old = previous.tasks.find(value => value.id === item.id);
          return old && old.revision > item.revision ? old : item;
        }) };
      });
      const active = result.tasks.find(item => item.id === activeId.current);
      if (active) upsert(active);
    } catch (failure) { if (live.current) setError(failure instanceof Error ? failure.message : "刷新失败，请重试。"); }
    finally { if (live.current) { setRefreshing(false); setLoading(false); } }
  }

  async function openEntry(entry: QueueEntry): Promise<void> {
    if (opening) return;
    const epoch = ++navigation.current;
    setOpening(true); setError("");
    try {
      const result = entry.task
        ? await b2Request<{ task: B2Task }>("/api/b2/tasks/" + encodeURIComponent(entry.task.id))
        : await b2Request<{ task: B2Task }>("/api/b2/tasks", {
          method: "POST", body: JSON.stringify({ shopId: shop.id, mode: "feedback", feedbackId: entry.review.id }),
        });
      if (live.current && epoch === navigation.current) showTask(result.task, !entry.task);
    } catch (failure) {
      if (live.current && epoch === navigation.current) setError(failure instanceof Error ? failure.message : "暂时无法打开任务。");
    } finally { if (live.current && epoch === navigation.current) setOpening(false); }
  }

  function chooseMode(next: B2Mode): void {
    if (mode === next) return;
    navigation.current++; activeId.current = null; setTask(null); setAutoGenerateId(null); setMode(next); setFilter("all");
    setOpening(false); setNewScenario(next === "rehearsal"); setListVisible(next === "feedback"); setError("");
    updateAddress(null, next);
  }
  function startScenario(): void {
    navigation.current++; activeId.current = null; setTask(null); setAutoGenerateId(null); setMode("rehearsal");
    setOpening(false); setNewScenario(true); setListVisible(false); setError(""); updateAddress(null, "rehearsal");
  }
  async function createScenario(scenario: Extract<B2CreateTaskInput, { mode: "rehearsal" }>["scenario"]): Promise<void> {
    setOpening(true); setError("");
    const epoch = ++navigation.current;
    try {
      const result = await b2Request<{ task: B2Task }>("/api/b2/tasks", {
        method: "POST", body: JSON.stringify({ shopId: shop.id, mode: "rehearsal", scenario }),
      });
      if (live.current && epoch === navigation.current) showTask(result.task, true);
    } finally { if (live.current && epoch === navigation.current) setOpening(false); }
  }

  const entries = useMemo<QueueEntry[]>(() => {
    if (!data) return [];
    if (mode === "rehearsal") return data.tasks.filter(item => item.mode === "rehearsal").map(item => ({ review: item.review, task: item }));
    const feedbacks: QueueEntry[] = data.feedbacks.map(review => ({
      review, task: data.tasks.find(item => item.mode === "feedback" && item.review.id === review.id),
    }));
    const ids = new Set(data.feedbacks.map(review => review.id));
    return [...feedbacks, ...data.tasks.filter(item => item.mode === "feedback" && !ids.has(item.review.id)).map(item => ({ review: item.review, task: item }))];
  }, [data, mode]);
  const visible = mode === "rehearsal" ? entries : entries.filter(entry => filter === "all" ||
    (filter === "pending" && entry.task?.handlingStatus !== "resolved") ||
    (filter === "draft" && Boolean(entry.task?.draft)) ||
    (filter === "resolved" && entry.task?.handlingStatus === "resolved"));

  return <div className={"b-workspace-page " + styles.page}>
    <MerchantPageHeader title="评价回复">
      <div className={styles.scope}>
        <label className={styles.shopSelect}><Store size={15} aria-hidden /><span className={styles.srOnly}>回复门店</span>
          <select value={shop.id} onChange={event => router.push("/agents/review-reply?" + new URLSearchParams({ shop: event.target.value }))}>
            {shops.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
          </select>
        </label>
        <button className={styles.iconButton} type="button" disabled={!data} onClick={() => setPreferencesOpen(true)} aria-label="门店回复偏好">
          <Settings2 size={16} aria-hidden /><span>回复偏好</span>
        </button>
      </div>
    </MerchantPageHeader>
    {error && <div className={styles.notice + " " + styles.error + " " + styles.pageError} role="alert">
      {error} <button type="button" className={styles.textButton} onClick={() => { void refresh(); }} disabled={refreshing}>重新读取</button>
    </div>}
    <div className={styles.stage} data-list={listVisible}>
      <aside className={styles.queue} aria-label="评价处理列表">
        <div className={styles.queueHeader}>
          <div className={styles.tabs} role="group" aria-label="回复工作方式">
            <button type="button" aria-pressed={mode === "feedback"} disabled={loading} onClick={() => chooseMode("feedback")}>处理反馈</button>
            <button type="button" aria-pressed={mode === "rehearsal"} disabled={loading} onClick={() => chooseMode("rehearsal")}>场景预演</button>
          </div>
          <h2>{mode === "feedback" ? "顾客内部反馈" : "我的预演"} <span className={styles.status}>{entries.length}</span></h2>
          <p>{mode === "feedback" ? "选中一条反馈，直接起草回复。" : "放入一条评价，试试自然的回应。"}</p>
          <div className={styles.queueTools}>
            {mode === "rehearsal" ? <button type="button" className={styles.textButton} onClick={startScenario} disabled={loading}><Plus size={14} aria-hidden />新建预演</button> :
              <select aria-label="筛选反馈" value={filter} onChange={event => setFilter(event.target.value as ListFilter)}>
                <option value="all">全部反馈</option><option value="pending">尚待处理</option><option value="draft">已有草稿</option><option value="resolved">已登记解决</option>
              </select>}
            <button type="button" className={styles.textButton} disabled={refreshing || loading} onClick={() => { void refresh(); }} aria-label="刷新评价列表">
              <RefreshCw size={13} aria-hidden className={refreshing ? styles.spinner : undefined} />刷新
            </button>
          </div>
        </div>
        <div className={styles.queueList}>
          {loading ? <div className={styles.queueEmpty} role="status"><LoaderCircle size={20} className={styles.spinner} aria-hidden />正在读取反馈…</div> :
            visible.length ? visible.map(entry => <button key={entry.task?.id || entry.review.id} type="button"
              className={styles.queueItem} aria-current={task?.review.id === entry.review.id} disabled={opening}
              onClick={() => { void openEntry(entry); }}>
              <div className={styles.rowMeta}>
                {entry.review.score !== null && <span className={styles.rating}><Star size={12} aria-hidden />{entry.review.score} 星</span>}
                <TaskStatus task={entry.task} />
                <time>{b2Time(entry.task?.updatedAt || entry.review.submitted, true)}</time>
              </div>
              <p>{entry.review.text}</p>
              <div className={styles.rowMeta}><span>{entry.review.pointLabel || (mode === "rehearsal" ? "模拟场景" : entry.review.sourceLabel)}</span><ChevronRight size={12} aria-hidden /></div>
            </button>) :
              <div className={styles.queueEmpty}><Inbox size={24} aria-hidden /><strong>{mode === "feedback" ? (filter === "all" ? "暂无内部反馈" : "没有符合筛选的反馈") : "还没有预演记录"}</strong>
                <p>{mode === "feedback" ? "顾客提交的内部反馈会出现在这里。" : "从一条模拟评价开始，保存你的处理思路。"}</p>
                {mode === "feedback" ? <button type="button" className={styles.textButton} onClick={startScenario}>先试试场景预演<ChevronRight size={13} aria-hidden /></button> :
                  <button type="button" className={styles.textButton} onClick={startScenario}>新建预演<Plus size={13} aria-hidden /></button>}
              </div>}
        </div>
        <div className={styles.queueFoot}>{mode === "feedback" ? "顾客确认的评价草稿仍可在顾客反馈页查看。" : "预演不会影响真实门店的反馈统计。"}</div>
      </aside>

      <section className={styles.main} aria-label="回复工作区">
        <div className={styles.mobileBar}>
          <button type="button" onClick={() => setListVisible(true)}><ArrowLeft size={15} aria-hidden />{mode === "feedback" ? "反馈列表" : "预演列表"}</button>
          <span>{shop.name}</span>
        </div>
        {opening && <div className={styles.notice} role="status"><LoaderCircle size={15} className={styles.spinner} aria-hidden /> 正在打开任务…</div>}
        {task ? <TaskEditor key={task.id} task={task} onTask={upsert} autoGenerate={autoGenerateId === task.id} /> :
          newScenario && data ? <RehearsalForm busy={opening} onCreate={createScenario} /> :
            <div className={styles.empty}>
              <div className={styles.emptyIcon}>{loading ? <LoaderCircle size={27} className={styles.spinner} aria-hidden /> : <MessageCircle size={27} aria-hidden />}</div>
              <h2>{loading ? "正在准备回复工作区" : entries.length ? "选一条反馈，认真回应每个问题" : "把顾客的反馈，变成具体的回应"}</h2>
              <p>{loading ? "正在读取当前门店的反馈和处理记录。" : entries.length ? "直接起草可编辑的回复，需要时再补充情况或调整语气。" : "有反馈时可以从左侧开始；也可以先用模拟场景，练习沟通与处理方式。"}</p>
              {!loading && <div className={styles.emptyActions}>
                <button type="button" className={styles.primary} onClick={startScenario}><FlaskConical size={16} aria-hidden />开始场景预演</button>
                {canViewFeedback && <Link className={styles.secondary} href={"/merchant/reviews?" + new URLSearchParams({ shop: shop.id })}><List size={15} aria-hidden />查看顾客反馈</Link>}
              </div>}
            </div>}
      </section>
    </div>
    {data && <PreferencesDialog shopId={shop.id} shopName={shop.name} preferences={data.preferences}
      open={preferencesOpen} onClose={() => setPreferencesOpen(false)}
      onSaved={preferences => { setData(previous => previous ? { ...previous, preferences } : previous); void refresh(); }} />}
  </div>;
}
