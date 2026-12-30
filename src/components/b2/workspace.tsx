/** 评价回复的分页反馈队列。服务端提供当前页的真实反馈与任务，审核按版本提交，详情按需加载。 */
"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { ChevronLeft, ChevronRight, Inbox, ListChecks, LoaderCircle, Plus, RefreshCw, Settings2, Store, X } from "lucide-react";
import {
  B2_PAGE_SIZE, b2BatchState, b2Status, type B2BatchInput, type B2BatchItem, type B2BatchProgress, type B2Filters,
  type B2Review, type B2ReviewInput, type B2ShopOption, type B2Task, type B2Workspace as WorkspaceData,
} from "@/domain/b2/schema";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { b2Request, b2ReviewTime } from "./api";
import { PreferencesDialog } from "./preferences-dialog";
import { canSelectFeedback, FeedbackRow } from "./feedback-row";
import { TaskEditor } from "./task-editor";
import { B2ImportDialog } from "./import-dialog";
import { ReviewFilters } from "./filters";
import { keepPageOrder, useListPosition, useWideWorkspace } from "./list-position";
import { SelectionToolbar } from "./selection-toolbar";
import { BatchProgress, inProgress, useBatchProgress } from "./batch-progress";
import styles from "./workspace.module.css";

/** 工作区会随门店切换重新挂载。深链仅在当前门店下打开。 */
interface WorkspaceProps {
  shop: B2ShopOption;
  shops: B2ShopOption[];
  initialTaskId?: string;
  initialFeedbackId?: string;
}

/** 需跟进与待处理、历史记录独立计数，可能包含相同评价。 */
const queues = [
  { key: "pending", name: "待处理", count: "pendingCount" },
  { key: "follow", name: "需跟进", count: "followCount" },
  { key: "history", name: "历史记录", count: "historyCount" },
] as const;
type Tab = typeof queues[number]["key"];
const ALL: B2Filters = {};
/** 本页展示的原评及其可选任务和操作依据，提交只取版本信息。 */
interface QueueRow {
  review: B2Review;
  task?: B2Task;
  item: B2BatchItem;
  state: ReturnType<typeof b2BatchState>;
}
/** 短期保留本次审核回执。撤销使用服务器返回的版本，不能覆盖其他人的后续修改。 */
interface Receipt {
  message: string;
  importId?: string;
  undo?: Pick<B2ReviewInput, "scope" | "items">;
}

/** 以当前已展示的草稿和任务版本为准，避免把后台更新的新稿当成本次选择。 */
function version({ id, revision, draftVersion }: B2Task): B2ReviewInput["items"][number] {
  return { id, revision, draftVersion };
}

/** 以原评而非任务作为选择键。没有回复任务时也允许主动起草或跳过。 */
function pageItems(data?: WorkspaceData): QueueRow[] {
  if (!data) return [];
  const tasks = new Map<string, B2Task>();
  for (const task of data.tasks) tasks.set(task.review.id, task);
  return data.feedbacks.map(/** 对尚无任务的反馈也按原评判断资格。 */ (review: B2Review): QueueRow => {
    const task = tasks.get(review.id);
    const item: B2BatchItem = { feedbackId: review.id, task: task && version(task) };
    return { review, task, item, state: b2BatchState(review, task) };
  });
}

/** 新起草的草稿必须重新核对，不能沿用原来尚无任务或正在编辑旧稿时的选择。 */
function matches(selected: Map<string, B2BatchItem>, { feedbackId, task }: B2BatchItem): boolean {
  const prior = selected.get(feedbackId);
  return !!prior && prior.task?.id === task?.id && prior.task?.revision === task?.revision &&
    prior.task?.draftVersion === task?.draftVersion;
}

/** 根据任务编号恢复详情，或对没有任务的顾客反馈执行幂等创建。 */
async function readTask(shopId: string, taskId?: string, feedbackId?: string, signal?: AbortSignal): Promise<B2Task> {
  const result = taskId
    ? await b2Request<{ task: B2Task }>("/api/b2/tasks/" + encodeURIComponent(taskId), { signal })
    : await b2Request<{ task: B2Task }>("/api/b2/tasks", {
      method: "POST", body: JSON.stringify({ shopId, mode: "feedback", feedbackId }), signal,
    });
  if (result.task.shopId !== shopId || result.task.mode !== "feedback" || result.task.review.sourceKind === "rehearsal") {
    throw new Error("这条反馈不属于当前门店。");
  }
  return result.task;
}

/** 同步任务深链，关闭详情时将地址恢复为当前门店。 */
function address(shop: string, task?: string): void {
  const query = new URLSearchParams({ shop });
  if (task) query.set("task", task);
  window.history.replaceState(window.history.state, "", "/agents/review-reply?" + query);
}

/** 仅发出变化信号，导航自行按当前登录范围读取最新待处理数量。 */
function notifyTasks(): void {
  window.dispatchEvent(new Event("b2:tasks-changed"));
}

/** 列表选择只在当前页生效。主动刷新和后台刷新保留仍可审核且版本未变的选项。 */
export function B2Workspace({ shop, shops, initialTaskId, initialFeedbackId }: WorkspaceProps): ReactElement {
  const router = useRouter();
  const [data, setData] = useState<WorkspaceData>();
  const [tab, setTab] = useState<Tab>("pending");
  const [task, setTask] = useState<B2Task>();
  const wide = useWideWorkspace();
  const pageRoot = useRef<HTMLDivElement>(null);
  useEffect(/** 软键盘压缩可视区时保持详情底部操作可达。 */ (): (() => void) | undefined => {
    const viewport = window.visualViewport;
    const root = pageRoot.current;
    if (!viewport || wide || !root) return;
    /** 原生缩放保持系统行为。 */
    function resize(): void {
      if (viewport?.scale === 1) root?.style.setProperty("--visible-height", viewport.height + "px");
    }
    resize();
    viewport.addEventListener("resize", resize);
    return /** 切到宽屏时恢复动态视口布局。 */ (): void => {
      viewport.removeEventListener("resize", resize);
      root.style.removeProperty("--visible-height");
    };
  }, [wide]);
  const [autoGenerate, setAutoGenerate] = useState(false);
  const [importing, setImporting] = useState(false);
  const [filters, setFilters] = useState<B2Filters>(ALL);
  const [choosing, setChoosing] = useState<B2Filters>();
  const applied = useRef<B2Filters>(ALL);
  const pendingView = useRef({ filters: ALL, page: 1 });
  const [batchMode, setBatchMode] = useState(false);
  const [preferences, setPreferences] = useState(false);
  const [selected, setSelected] = useState(new Map<string, B2BatchItem>());
  const { batches, remember, forget, recheck, sync } = useBatchProgress(shop.id);
  const [receipt, setReceipt] = useState<Receipt>();
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const live = useRef(true);
  const { list, capture, reset } = useListPosition(data);
  const progressPanel = useRef<HTMLDivElement>(null);
  const page = data?.page ?? 1;
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / B2_PAGE_SIZE));
  const history = tab === "history";
  const rows = pageItems(data);
  // 桌面首项复用只读列表快照。仅手动点开、起草或手写时为无任务原评建档。
  const current = task ?? (wide ? rows[0]?.task : undefined);
  const index = current ? rows.findIndex(/** 以反馈为稳定键。 */ (row): boolean =>
    row.review.id === current.review.id) : wide && rows.length ? 0 : -1;
  const preview = !current && wide ? rows[0]?.review : undefined;
  const position = index >= 0 ? (page - 1) * B2_PAGE_SIZE + index + 1 : undefined;
  const eligible = tab !== "pending" ? [] : rows.filter(/** 排除只能逐条处理的稿件。 */ (row: QueueRow): boolean => canSelectFeedback(row.state));
  const checked = eligible.filter(/** 只处理所见版本。 */ (row: QueueRow): boolean => matches(selected, row.item));
  const toDraft = checked.filter(/** 无稿项只参与起草。 */ (row: QueueRow): boolean => row.state === "draft");
  const toReview = checked.flatMap(/** 采用与跳过使用相同的已审校集合。 */ (row: QueueRow): B2ReviewInput["items"] =>
    row.state === "adopt" && row.item.task ? [row.item.task] : []);
  const checkAll = checked.length > 0 && checked.length === eligible.length;
  const blocked = busy || refreshing;
  const loading = !data && refreshing;

  /** 较迟完成的旧请求不能覆盖切页和审核后的队列。空白末页自动回退。 */
  const load = useCallback(async (target: Tab, number: number, quiet = false, next = applied.current, preservePosition = true): Promise<WorkspaceData | undefined> => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!quiet) setRefreshing(true);
    try {
      /** 所有筛选和分页都交由服务端按当前经营者门店执行。 */
      function getPage(index: number): Promise<WorkspaceData> {
        const query = new URLSearchParams({ shop: shop.id, tab: target, page: String(index) });
        for (const [key, value] of Object.entries(next)) if (value) query.set(key, value);
        return b2Request<WorkspaceData>("/api/b2/workspace?" + query, { signal: controller.signal });
      }
      let result = await getPage(number);
      const last = Math.max(1, Math.ceil(result.total / B2_PAGE_SIZE));
      if (result.page > last && !controller.signal.aborted) result = await getPage(last);
      if (controller.signal.aborted || !live.current) return;
      setSelected(
        /** 翻页由显式导航清空，刷新仅剔除版本或资格失效的勾选。 */
        (previous: Map<string, B2BatchItem>): Map<string, B2BatchItem> => {
          const kept = new Map<string, B2BatchItem>();
          for (const { state, item } of pageItems(result)) {
            if (canSelectFeedback(state) && matches(previous, item)) kept.set(item.feedbackId, item);
          }
          return kept;
        },
      );
      sync(result.activeBatches ?? [], controller.signal);
      if (target === "pending" && !next.importId) {
        pendingView.current = { filters: next, page: result.page };
      }
      if (target !== "pending" || !result.feedbacks.length) setBatchMode(false);
      if (preservePosition) {
        capture();
        setTask(/** 只接受当前详情的同版或更新快照。 */ (previous): B2Task | undefined =>
          result.tasks.find(/** 保留不在当前页的深链详情。 */ (item): boolean =>
            item.id === previous?.id && item.revision >= previous.revision) ?? previous);
      } else {
        reset();
        setTask(undefined);
        setAutoGenerate(false);
        address(shop.id);
      }
      applied.current = next;
      setFilters(next);
      setTab(target);
      setData(current => quiet ? keepPageOrder(current, result) : result);
      setLoadError("");
      if (!quiet) setError("");
      return result;
    } catch (failure) {
      if (!controller.signal.aborted) setLoadError(failure instanceof Error ? failure.message : "暂时无法读取反馈，请刷新重试。");
    } finally {
      if (!controller.signal.aborted) {
        setRefreshing(false);
        setChoosing(undefined);
      }
    }
  }, [capture, reset, shop.id, sync]);

  /** 详情按需挂载。已排队、生成中、失败或有历史稿件的任务不自动重复请求。 */
  const open = useCallback(async (id?: string, feedbackId?: string, signal?: AbortSignal, generate = false): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      const current = await readTask(shop.id, id, feedbackId, signal);
      if (!live.current || signal?.aborted) return;
      setAutoGenerate(generate && !id && Boolean(feedbackId) && b2Status(current) === "pending" && !current.draftVersion);
      setTask(current);
      setData(/** 新建任务后同一反馈只能按任务版本选择。 */ (previous): WorkspaceData | undefined => {
        if (!previous?.feedbacks.some(/** 深链可指向其他分页。 */ (entry): boolean => entry.id === current.review.id)) return previous;
        return { ...previous, tasks: [...previous.tasks.filter(/** 替换旧快照。 */ (entry): boolean => entry.id !== current.id), current] };
      });
      address(shop.id, current.id);
    } catch (failure) {
      if (!signal?.aborted && live.current) setError(failure instanceof Error ? failure.message : "暂时无法打开反馈。");
    } finally {
      if (!signal?.aborted && live.current) setBusy(false);
    }
  }, [shop.id]);

  useEffect(/** 进入门店时只读取一次首屏。反馈页的链接另外打开相应任务。 */ (): (() => void) => {
    live.current = true;
    const controller = new AbortController();
    queueMicrotask(/** 跳过已卸载的初始化，避免重复创建反馈任务或触发起草。 */ (): void => {
      if (controller.signal.aborted) return;
      void load("pending", 1);
      if (initialTaskId || initialFeedbackId) void open(initialTaskId, initialFeedbackId, controller.signal, true);
    });
    return /** 切店时中止原有读请求。 */ (): void => {
      live.current = false;
      controller.abort();
      request.current?.abort();
    };
  }, [initialFeedbackId, initialTaskId, load, open]);

  const processing = batches.some(inProgress) || data?.tasks.some(/** 调度、重试和执行中均需及时刷新。 */ (entry): boolean => Boolean(entry.run || entry.automation));
  useEffect(/** 正在编辑时由详情独立轮询，避免列表刷新干扰本地编辑。 */ (): (() => void) | undefined => {
    if (!data || (task && !batchMode) || preferences || importing || blocked) return;
    const timer = setInterval(/** 有后台任务时缩短更新间隔，隐藏标签页暂停。 */ (): void => {
      if (!document.hidden) void load(tab, page, true);
    }, processing ? 3000 : 30000);
    return /** 离开当前页停止轮询。 */ (): void => clearInterval(timer);
  }, [data, task, batchMode, preferences, importing, blocked, load, tab, page, processing]);

  const signature = data && JSON.stringify([data.pendingCount, data.historyCount, data.followCount, ...data.tasks.map(b2Status)]);
  const previous = useRef<string | undefined>(undefined);
  useEffect(/** 工作区从等待起草转为可审核时一并更新导航。 */ (): void => {
    if (previous.current !== undefined && previous.current !== signature) notifyTasks();
    previous.current = signature;
  }, [signature]);

  /** 切换列表或分页前清空本页选择和已有操作回执。 */
  function navigate(target: Tab, number: number, next = filters): void {
    setSelected(new Map());
    setReceipt(undefined);
    void load(target, number, false, next, false);
  }

  /** 连续点选以当前可见选项为准。只采用最后一次请求的结果，失败时恢复与列表一致的筛选。 */
  function changeFilters(next: B2Filters): void {
    setChoosing(next);
    navigate(tab, 1, next);
  }

  /** 从刚导入的评价返回时恢复本店待处理页的手动筛选。 */
  function returnToList(): void {
    navigate("pending", pendingView.current.page, pendingView.current.filters);
  }

  /** 收到新稿或保存回执后更新所见版本，原勾选不能用于新稿。 */
  const update = useCallback((next: B2Task): void => {
    if (!live.current || next.shopId !== shop.id) return;
    setTask(/** 只关联显式打开的详情。 */ (previous): B2Task | undefined =>
      previous?.id === next.id && previous.revision <= next.revision ? next : previous);
    setData(/** 只修改本页已有任务。 */ (previous): WorkspaceData | undefined => previous && ({
      ...previous, tasks: previous.tasks.map(/** 忽略过时回执。 */ (entry): B2Task =>
        entry.id === next.id && next.revision >= entry.revision ? next : entry),
    }));
  }, [shop.id]);

  /** 详情分步切换可跨页。翻页先按当前条件查询，再请求那一页的目标任务。 */
  async function step(direction: -1 | 1): Promise<void> {
    if (blocked || index === -1) return;
    let row = rows[index + direction];
    if (!row) {
      setSelected(new Map());
      const result = await load(tab, page + direction, false, filters, false);
      if (!result || !live.current) return;
      const entries = pageItems(result);
      row = entries[direction === 1 ? 0 : entries.length - 1];
    }
    if (row) await open(row.task?.id, row.review.id);
  }

  const canGoBack = !!position && position > 1 && !blocked;
  const canGoNext = !!position && position < (data?.total ?? 0) && !blocked;
  const previousEntry = canGoBack ?
    /** 保留筛选进入上一条。 */ (): void => { void step(-1); } : undefined;
  const nextEntry = canGoNext ?
    /** 保留筛选进入下一条。 */ (): void => { void step(1); } : undefined;

  /** 关闭后恢复列表地址，并读取后台刚完成的起草、登记和审核结果。 */
  function dismiss(): void {
    if (task) { setTask(undefined); setAutoGenerate(false); address(shop.id); }
    void load(tab, page);
  }

  /** 混选时保留未参与本次操作的其他评价。 */
  function uncheck(tasks: B2Task[]): void {
    setSelected(current => {
      const remaining = new Map(current);
      for (const entry of tasks) remaining.delete(entry.review.id);
      return remaining;
    });
  }

  /** 单条、批量和撤销使用相同的服务端原子操作。出错时不移动列表项。 */
  async function submit(action: B2ReviewInput["action"], selection: Pick<B2ReviewInput, "scope" | "items">): Promise<void> {
    const body: B2ReviewInput = { ...selection, action, shopId: shop.id };
    setBusy(true);
    setError("");
    try {
      const { tasks } = await b2Request<{ tasks: B2Task[] }>("/api/b2/review", { method: "POST", body: JSON.stringify(body) });
      if (!live.current) return;
      const count = tasks.length;
      const message = action === "adopt" ? `已采用 ${count} 条，未发送。` : action === "skip" ?
        `已将 ${count} 条标为无需回复。` : task || history ? "已移回待处理。" : "已撤销本次操作。";
      setReceipt({ message, undo: action === "reopen" ? undefined : { scope: body.scope, items: tasks.map(version) } });
      uncheck(tasks);
      dismiss();
    } finally {
      if (live.current) setBusy(false);
    }
  }

  /** 批量起草接受尚未建档的原评，决定和撤销始终按已核对的版本提交。 */
  async function batch(action: B2ReviewInput["action"] | "draft" | "cancel", progress?: B2BatchProgress): Promise<void> {
    if (blocked) return;
    request.current?.abort();
    setBusy(true);
    setError("");
    try {
      if (action === "adopt" || action === "reopen" || action === "skip") {
        if (action === "reopen") {
          if (receipt?.undo) await submit(action, receipt.undo);
        } else if (toReview.length) {
          await submit(action, { scope: "batch", items: toReview });
        }
        return;
      }
      if (action === "cancel") {
        const result = await b2Request<{ progress: B2BatchProgress }>("/api/b2/batch", {
          method: "POST", body: JSON.stringify({ shopId: shop.id, action, batchId: progress?.batchId }),
        });
        if (!live.current) return;
        remember(result.progress);
      } else {
        const items = progress ? progress.retryItems :
          toDraft.map(/** 新起草只带原评及页面已展示的任务版本。 */ (entry: QueueRow): B2BatchItem => entry.item);
        if (!items?.length) return;
        const body: B2BatchInput = { shopId: shop.id, action, items };
        const result = await b2Request<{ tasks: B2Task[]; progress?: B2BatchProgress }>("/api/b2/batch", {
          method: "POST", body: JSON.stringify(body),
        });
        if (!live.current) return;
        uncheck(result.tasks);
        if (result.progress) {
          if (progress) forget(progress.batchId);
          remember(result.progress);
          if (!receipt?.undo) setReceipt(undefined);
          progressPanel.current?.scrollIntoView?.({ block: "nearest" });
        }
      }
      void load(tab, page);
    } catch (failure) {
      if (!live.current) return;
      setError(failure instanceof Error ? failure.message : "操作未完成，请重试。");
      if (action === "reopen") setReceipt(undefined);
      if (progress) recheck(progress.batchId);
      void load(tab, page, true);
    } finally {
      if (live.current) setBusy(false);
    }
  }

  /** 同时保留无任务状态和已有任务的版本信息。 */
  function toggle(item: B2BatchItem): void {
    const next = new Map(selected);
    if (matches(next, item)) next.delete(item.feedbackId);
    else next.set(item.feedbackId, item);
    setSelected(next);
  }

  /** 全选只保留当前页可操作行的版本，再次点击时清空本页选择。 */
  function toggleAll(): void {
    const next = new Map<string, B2BatchItem>();
    if (!checkAll) {
      for (const { item } of eligible) next.set(item.feedbackId, item);
    }
    setSelected(next);
  }

  return <div ref={pageRoot} className={"b-workspace-page " + styles.page} data-focused={!!task}>
    <MerchantPageHeader title="评价回复">
      <div className={styles.scope}>
        <label className={styles.shopSelect}><Store size={16} aria-hidden="true" />
          <select aria-label="回复门店" value={shop.id} disabled={blocked}
            onChange={/** 切换门店由服务端重新校验归属。 */ (event): void =>
              router.push("/agents/review-reply?" + new URLSearchParams({ shop: event.target.value }))}>
            {shops.map(/** 门店范围取自当前经营者。 */ (option): ReactElement =>
              <option key={option.id} value={option.id}>{option.name}</option>)}
          </select>
        </label>
        <button className={styles.iconButton} type="button" disabled={!data || blocked} onClick={/** 按需挂载偏好。 */ (): void =>
          setPreferences(true)} aria-label="门店回复偏好"><Settings2 size={16} aria-hidden="true" />回复偏好</button>
        <button className={styles.primary} type="button" disabled={blocked}
          onClick={() => setImporting(true)}><Plus size={16} aria-hidden="true" />添加评价</button>
      </div>
    </MerchantPageHeader>
    <div className={styles.main}>
    <section className={styles.queue} aria-label="评价处理列表" aria-busy={refreshing}>
      <div className={styles.tabs} role="group" aria-label="反馈列表">
        {queues.map(/** 计数是本店整个队列的总数，不随临时筛选改变。 */ ({ key, name, count }): ReactElement =>
          <button key={key} type="button" aria-label={name} disabled={blocked} aria-pressed={tab === key}
            onClick={/** 新队列从全部条件的首页开始。 */ (): void => navigate(key, 1, ALL)}>
            {name}{data && <span data-tab={key}>{data[count] ?? 0}</span>}
          </button>)}
        <button type="button" className={styles.refresh} disabled={blocked} aria-label="刷新评价列表"
          onClick={/** 重读当前范围。 */ (): void => { void load(tab, page); }}>
          <RefreshCw size={15} aria-hidden="true" className={refreshing ? styles.spinner : undefined} />
        </button>
      </div>
      <ReviewFilters tab={tab} filters={choosing ?? filters} disabled={blocked && !choosing}
        onReturn={returnToList} onChange={changeFilters}>
        {tab === "pending" && rows.length > 0 ? <button type="button" disabled={blocked}
          onClick={/** 退出后不保留旧稿的勾选。 */ (): void => {
            setSelected(new Map());
            setBatchMode(!batchMode);
          }}>
          {batchMode ? <X size={15} aria-hidden /> : <ListChecks size={15} aria-hidden />}
          {batchMode ? "退出批量" : "批量处理"}
        </button> : <span>{data?.total ?? 0} 条</span>}
      </ReviewFilters>
      {tab === "pending" && <div ref={progressPanel} className={styles.progressPanel}>
        {batches.map(progress =>
          <BatchProgress key={progress.batchId} batch={progress} disabled={blocked}
            onCancel={() => void batch("cancel", progress)} onRetry={() => void batch("draft", progress)}
            onClose={() => forget(progress.batchId)} />)}
      </div>}
      <div className={styles.reviewActions}>
        {batchMode && tab === "pending" && <SelectionToolbar disabled={blocked} eligible={eligible.length}
          ready={toReview.length} drafts={toDraft.length}
          retry={toDraft.every(/** 仅起草项全部失败时标为重试。 */ (row: QueueRow): boolean => Boolean(row.task?.runError))}
          onToggle={toggleAll}
          onAction={/** 按动作分别提交可处理项。 */ (action: Parameters<typeof batch>[0]): void => { void batch(action); }} />}
        {receipt && <div className={styles.receipt}><span role="status">{receipt.message}</span>
          {receipt.undo && <button type="button" className={styles.textButton} disabled={blocked}
            onClick={() => void batch("reopen")}>撤销</button>}
          {receipt.importId && <button type="button" className={styles.textButton} disabled={blocked}
            onClick={() => navigate("pending", 1, { importId: receipt.importId })}>查看刚导入的评价</button>}
        </div>}
        {(error || loadError) && <div className={styles.notice + " " + styles.error} role="alert">{error || loadError}</div>}
      </div>
      <div className={styles.list} ref={list}>
      {loading ? <div className={styles.empty} role="status"><LoaderCircle size={20} className={styles.spinner} />正在读取反馈…</div> :
        rows.map(/** 阅读位置与勾选独立。 */ (row: QueueRow, order: number): ReactElement =>
          <FeedbackRow key={row.review.id} review={row.review} index={order} task={row.task} current={order === index}
            batchMode={batchMode} selected={matches(selected, row.item)}
            disabled={blocked} onToggle={/** 切换所见版本。 */ (): void => toggle(row.item)}
            onOpen={/** 打开或建立当前反馈详情。 */ (): void => { void open(row.task?.id, row.review.id); }} />)}
      {data && !data.feedbacks.length && !error && !loadError && <div className={styles.empty}>
        <Inbox size={24} aria-hidden="true" />
        {filters.importId ? "本次导入的评价已处理完毕" : Object.values(filters).some(Boolean) ? "没有符合条件的评价"
          : history ? "暂无历史记录" : tab === "follow" ? "暂无需跟进的评价" : "暂无待处理评价"}
        {!filters.importId && Object.values(filters).some(Boolean) &&
          <button type="button" className={styles.textButton} disabled={blocked}
            onClick={() => navigate(tab, 1, {})}>查看全部评价</button>}
      </div>}
      </div>
      {pages > 1 && <nav className={styles.pagination} aria-label="反馈分页">
        <button type="button" className={styles.secondary} disabled={blocked || page <= 1}
          onClick={/** 上一页。 */ (): void => navigate(tab, page - 1)}>上一页</button>
        <span>第 {page} / {pages} 页</span>
        <button type="button" className={styles.secondary} disabled={blocked || page >= pages}
          onClick={/** 下一页。 */ (): void => navigate(tab, page + 1)}>下一页</button>
      </nav>}
    </section>
    {current ? <TaskEditor task={current} onTask={update} onDismiss={dismiss} autoGenerate={!!task && autoGenerate}
      position={position} count={data?.total} onPrevious={previousEntry} onNext={nextEntry}
      onReview={/** 详情提交前已串行保存最新草稿。 */ (action, saved): Promise<void> =>
        submit(action, { scope: "single", items: [version(saved)] })} /> :
      preview ? <section className={styles.preview} aria-label="评价详情">
        <header>
          <h2>评价详情</h2><span>{position} / {data?.total}</span>
          <button type="button" className={styles.secondary} aria-label="上一条" disabled={!canGoBack}
            onClick={previousEntry}><ChevronLeft size={16} aria-hidden /></button>
          <button type="button" className={styles.secondary} aria-label="下一条" disabled={!canGoNext}
            onClick={nextEntry}><ChevronRight size={16} aria-hidden /></button>
        </header>
        <div>
          <small>{preview.sourceKind === "platform_review" ? preview.sourceLabel : "店内反馈"} · {b2ReviewTime(preview)}
            {" · "}{preview.score === null ? "无评分" : preview.score + " 星"}</small>
          <blockquote>{preview.text}</blockquote>
          <div className={styles.scope}>
            <button type="button" disabled={blocked} className={styles.secondary}
              onClick={/** 手写仅创建或读取任务。 */ (): void => { void open(undefined, preview.id); }}>手写回复</button>
            <button type="button" disabled={blocked} className={styles.primary}
              onClick={/** 有明确意图时才调用模型。 */ (): void => { void open(undefined, preview.id, undefined, true); }}>起草回复</button>
          </div>
        </div>
      </section> : wide && <div className={styles.placeholder}><Inbox size={30} aria-hidden />{loading ? "正在读取评价…" : "暂无评价"}</div>}
    </div>
    {importing && <B2ImportDialog shop={shop} onDismiss={() => setImporting(false)}
      onImported={result => {
        setImporting(false);
        setSelected(new Map());
        setBatchMode(false);
        setReceipt({ importId: result.importId, message: `已添加 ${result.added} 条评价`
          + (result.duplicates ? `，跳过 ${result.duplicates} 条重复记录` : "") });
        void load("pending", 1, false, pendingView.current.filters);
        if (result.feedbackId) void open(undefined, result.feedbackId, undefined, true);
      }} />}
    {data && preferences && <PreferencesDialog shopId={shop.id} shopName={shop.name} preferences={data.preferences}
      onClose={/** 放弃偏好修改。 */ (): void => setPreferences(false)}
      onSaved={() => {
        setPreferences(false);
        if (filters.scope === "auto") navigate("pending", 1, filters);
        else void load(tab, page);
      }} />}
  </div>;
}
