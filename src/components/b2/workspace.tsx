/** 评价回复的分页反馈队列。服务端提供当前页的真实反馈与任务，审核按版本提交，详情按需加载。 */
"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { Inbox, ListChecks, LoaderCircle, Plus, RefreshCw, Settings2, Store, X } from "lucide-react";
import {
  B2_PAGE_SIZE, b2BatchState, b2ContentFlag, b2Status, type B2BatchInput, type B2BatchItem, type B2BatchProgress, type B2Filters,
  type B2Review, type B2ReviewInput, type B2ShopOption, type B2Task, type B2Workspace as WorkspaceData,
} from "@/domain/b2/schema";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { B2ApiError, b2Request } from "./api";
import { OriginalReview, ReviewHeader } from "./review-detail";
import detail from "./task-editor.module.css";
import { PreferencesDialog } from "./preferences-dialog";
import { canSelectFeedback, FeedbackRow } from "./feedback-row";
import { TaskEditor } from "./task-editor";
import { localDraftStatus } from "./use-task-draft";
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
  resume?: { page: number; top: number };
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

/** 将详情请求得到的任务和当前页一并提交，无任务的原评也只更新一次。 */
function withTask(data: WorkspaceData, task: B2Task): WorkspaceData {
  if (!data.feedbacks.some(/** 深链可能指向其他分页。 */ (entry): boolean => entry.id === task.review.id)) return data;
  return { ...data, tasks: [...data.tasks.filter(/** 替换旧任务。 */ (entry): boolean => entry.id !== task.id), task] };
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
  const [resolvingLink, setResolvingLink] = useState(Boolean(initialTaskId || initialFeedbackId));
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
  const [pendingDrafts, setPendingDrafts] = useState(new Set<string>());
  const { batches, remember, forget, recheck, sync } = useBatchProgress(shop.id);
  const [receipt, setReceipt] = useState<Receipt>();
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const live = useRef(true);
  const mobileDetail = !wide && !!task;
  const { list, capture, reset, scrollTop, restoreOnRefresh, beforeDetail } = useListPosition(data, mobileDetail);
  const progressPanel = useRef<HTMLDivElement>(null);
  const page = data?.page ?? 1;
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / B2_PAGE_SIZE));
  const history = tab === "history";
  const rows = pageItems(data);
  // 桌面首项复用只读列表快照。仅手动点开、起草或手写时为无任务原评建档。
  const showFirst = wide && !resolvingLink;
  const current = task ?? (showFirst ? rows[0]?.task : undefined);
  const index = current ? rows.findIndex(/** 以反馈为稳定键。 */ (row): boolean =>
    row.review.id === current.review.id) : showFirst && rows.length ? 0 : -1;
  const preview = !current && showFirst ? rows[0]?.review : undefined;
  const position = index >= 0 ? (page - 1) * B2_PAGE_SIZE + index + 1 : undefined;
  const eligible = tab !== "pending" ? [] : rows.filter(/** 未同步的本地手稿不能沿用服务器旧稿的资格。 */ (row: QueueRow): boolean =>
    !pendingDrafts.has(row.review.id) && canSelectFeedback(row.state));
  const checked = eligible.filter(/** 只处理所见版本。 */ (row: QueueRow): boolean => matches(selected, row.item));
  const toDraft = checked.filter(/** 无稿项只参与起草。 */ (row: QueueRow): boolean => row.state === "draft");
  const toReview = checked.flatMap(/** 采用与跳过使用相同的已审校集合。 */ (row: QueueRow): B2ReviewInput["items"] =>
    row.state === "adopt" && row.item.task ? [row.item.task] : []);
  const draftable = eligible.filter(/** 只有无稿项能使用全选。 */ (row): boolean => row.state === "draft");
  const checkAll = toDraft.length > 0 && toDraft.length === draftable.length;
  const blocked = busy || refreshing;
  const loading = !data && refreshing;

  const draftPending = useCallback(/** 一旦手改就撤销旧勾选。恢复或保存完成后也必须由商家重新选择。 */
    (feedbackId: string, pending: boolean): void => {
      setPendingDrafts(/** 仅由当前详情确认解除该条的暂停。 */ (previous: Set<string>): Set<string> => {
        if (previous.has(feedbackId) === pending) return previous;
        const next = new Set(previous);
        if (pending) next.add(feedbackId);
        else next.delete(feedbackId);
        return next;
      });
      if (pending) setSelected(/** 不影响其他原评。 */ (previous: Map<string, B2BatchItem>): Map<string, B2BatchItem> => {
        if (!previous.has(feedbackId)) return previous;
        const next = new Map(previous);
        next.delete(feedbackId);
        return next;
      });
    }, []);

  /** 较迟完成的旧请求不能覆盖切页和审核后的队列。空白末页自动回退。 */
  const load = useCallback(async (
    target: Tab, number: number, quiet = false, next = applied.current,
    view: "keep" | "list" | "previous" | "next" = "keep",
  ): Promise<WorkspaceData | undefined> => {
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
      // 跨页时等目标任务就绪再同时替换列表和详情，不能先展示列表或新页首项。
      let destination: B2Task | undefined;
      if (view === "previous" || view === "next") {
        const row = pageItems(result).at(view === "previous" ? -1 : 0);
        if (row) {
          destination = await readTask(shop.id, row.task?.id, row.review.id, controller.signal);
          if (controller.signal.aborted || !live.current) return;
          result = withTask(result, destination);
        }
      }
      const buffered = new Set<string>(), saved = new Set<string>();
      for (const entry of result.tasks) {
        const status = localDraftStatus(entry);
        if (status === "pending") buffered.add(entry.review.id);
        if (status === "saved") saved.add(entry.review.id);
      }
      if (buffered.size || saved.size) setPendingDrafts(/** 跨页保留其他未同步项。 */ (previous: Set<string>): Set<string> => {
        const next = new Set([...previous, ...buffered]);
        for (const id of saved) next.delete(id);
        return next;
      });
      setSelected(
        /** 翻页由显式导航清空，刷新仅剔除版本或资格失效的勾选。 */
        (previous: Map<string, B2BatchItem>): Map<string, B2BatchItem> => {
          const kept = new Map<string, B2BatchItem>();
          if (view !== "keep") return kept;
          for (const { state, item } of pageItems(result)) {
            if (!buffered.has(item.feedbackId) && canSelectFeedback(state) && matches(previous, item)) kept.set(item.feedbackId, item);
          }
          return kept;
        },
      );
      sync(result.activeBatches ?? [], controller.signal);
      if (target === "pending" && !next.importId) {
        pendingView.current = { filters: next, page: result.page };
      }
      if (target !== "pending" || !result.feedbacks.length) setBatchMode(false);
      if (view === "keep") {
        capture();
        setTask(/** 只接受当前详情的同版或更新快照。 */ (previous): B2Task | undefined =>
          result.tasks.find(/** 保留不在当前页的深链详情。 */ (item): boolean =>
            item.id === previous?.id && item.revision >= previous.revision) ?? previous);
      } else {
        reset();
        if (view === "list") setReceipt(undefined);
        setTask(destination);
        setAutoGenerate(false);
        address(shop.id, destination?.id);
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
  const open = useCallback(async (id?: string, feedbackId?: string, signal?: AbortSignal, generate = false): Promise<boolean> => {
    setBusy(true);
    setError("");
    try {
      const current = await readTask(shop.id, id, feedbackId, signal);
      if (!live.current || signal?.aborted) return false;
      setAutoGenerate(generate && !id && Boolean(feedbackId) && b2Status(current) === "pending" && !current.draftVersion);
      setTask(current);
      setData(/** 新建任务后同一反馈只能按任务版本选择。 */ (previous): WorkspaceData | undefined =>
        previous && withTask(previous, current));
      address(shop.id, current.id);
      return true;
    } catch (failure) {
      if (!signal?.aborted && live.current) setError(failure instanceof Error ? failure.message : "暂时无法打开反馈。");
      return false;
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
      if (initialTaskId || initialFeedbackId) {
        void open(initialTaskId, initialFeedbackId, controller.signal, true).finally(
          /** 链接失败时才回到普通列表，不能先闪现首条。 */ (): void => {
            if (!controller.signal.aborted) setResolvingLink(false);
          });
      }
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

  /** 切换成功后随新列表清空勾选和回执，等待期间保持原布局。 */
  function navigate(target: Tab, number: number, next = filters): void {
    void load(target, number, false, next, "list");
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
    const row = rows[index + direction];
    if (row) await open(row.task?.id, row.review.id);
    else await load(tab, page + direction, false, filters, direction === 1 ? "next" : "previous");
  }

  const canGoBack = !!position && position > 1;
  const canGoNext = !!position && position < (data?.total ?? 0);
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

  /** 刷新结果时按原顺序先试后一条、再试前一条，避免服务器重排后跳回首条。 */
  async function advance(finished: B2Task): Promise<void> {
    const result = await load(tab, page);
    if (!live.current) return;
    if (!result) {
      // 决定已成功，只有下一条读取失败。保留回执中的快照，不能再展示可重复提交的旧稿。
      update(finished);
      return;
    }
    const options = pageItems(result).filter(/** 跟进页中已采用的评价可能仍然存在。 */ (entry): boolean =>
      entry.review.id !== finished.review.id);
    const order = index < 0 ? [] : [...rows.slice(index + 1), ...rows.slice(0, index).reverse()];
    const next = order.map(/** 使用服务器刚返回的版本。 */ (row) =>
      options.find(/** 找出当前条件下仍存在的相邻项。 */ (entry): boolean => entry.review.id === row.review.id))
      .find(Boolean) ?? options[0];
    if (next && !next.task) {
      if (!await open(undefined, next.review.id) && live.current) update(finished);
    } else {
      setTask(next?.task);
      setAutoGenerate(false);
      address(shop.id, next?.task?.id);
    }
  }

  /** 本条成功后只去掉冲突的状态筛选。显式固定当前详情，避免新排序把手机用户送回列表。 */
  function delivered(next: B2Task): void {
    if (next.id !== current?.id || next.shopId !== shop.id || applied.current !== filters) return;
    if (filters.status && filters.status !== b2Status(next)) {
      setTask(next);
      setSelected(new Map());
      address(shop.id, next.id);
      void load(tab, 1, false, { ...filters, status: undefined });
    } else if (tab === "follow" || current.runError || current.analysis?.needsHuman !== next.analysis?.needsHuman) {
      void load(tab, page, true);
    }
  }

  /** 已回复由商家主动登记。备注只有在退出跟进范围时才切换评价。 */
  function recorded(next: B2Task): void {
    const replied = !!next.manuallyRepliedAt && !current?.manuallyRepliedAt;
    const resolved = next.handlingStatus === "resolved" && current?.handlingStatus !== "resolved";
    if (replied) setReceipt({ message: "已记录实际回复。" });
    if ((tab === "pending" && replied) || (tab === "follow" && resolved)) void advance(next);
    else void load(tab, page);
  }

  /** 单条、批量和撤销共用版本化审核。回执丢失时只读核对，不自动重发决定。 */
  async function submit(
    action: B2ReviewInput["action"], selection: Pick<B2ReviewInput, "scope" | "items">,
    saved?: B2Task, copied = false, copyUnsynced = false,
  ): Promise<void> {
    const body: B2ReviewInput = { ...selection, action, shopId: shop.id };
    const resume = { page, top: scrollTop() };
    const undo = action === "reopen" && !saved;
    request.current?.abort();
    setBusy(true);
    setError("");
    try {
      let tasks: B2Task[];
      try {
        const response = await b2Request<{ tasks: B2Task[] }>("/api/b2/review", { method: "POST", body: JSON.stringify(body) });
        tasks = response.tasks;
      } catch (failure) {
        if (!saved || action === "reopen" || !live.current || (failure instanceof B2ApiError && failure.status < 500)) throw failure;
        const latest = await readTask(shop.id, saved.id).catch(/** 未知状态保留重查入口。 */ (): undefined => undefined);
        if (!latest || latest.revision !== saved.revision + 1 || latest.decision?.kind !== action ||
          latest.decision.draftVersion !== saved.draftVersion || latest.decision.draft !== saved.draft || latest.manuallyRepliedAt) {
          throw new B2ApiError("暂时无法确认操作结果。", 502);
        }
        if (!live.current) return;
        // 另一窗口可能恰好处理了相同稿件。无直接回执时不提供撤销。
        setReceipt({ message: action === "adopt" ? "这条回复已采用。" : "这条评价已标记无需回复。" });
        uncheck([latest]);
        await advance(latest);
        return;
      }
      if (!live.current) return;
      const count = tasks.length;
      const message = action === "adopt" ? copied ? "已采用并复制" + (copyUnsynced ? "，复制记录暂未同步" : "。")
        : `已采用 ${count} 条，未发送。` : action === "skip" ?
        `已将 ${count} 条标为无需回复。` : undo ? "已撤销本次操作。" : "已移回待处理。";
      setReceipt({ message, resume: saved ? resume : undefined,
        undo: action === "reopen" ? undefined : { scope: body.scope, items: tasks.map(version) } });
      uncheck(tasks);
      if (saved && action !== "reopen") {
        await advance(tasks[0]);
      } else if (undo && receipt?.resume) {
        restoreOnRefresh(receipt.resume.top);
        await load(tab, receipt.resume.page);
        if (!live.current) return;
        setTask(tasks[0]);
        setAutoGenerate(false);
        address(shop.id, tasks[0].id);
      } else {
        dismiss();
      }
    } finally {
      if (live.current) setBusy(false);
    }
  }

  /** 批量起草接受尚未建档的原评，决定和撤销始终按已核对的版本提交。 */
  async function batch(action: B2ReviewInput["action"] | "draft" | "cancel", progress?: B2BatchProgress): Promise<void> {
    if (blocked) return;
    if (action === "draft" && progress?.retryItems?.some(/** 失败批次同样不能绕过手改。 */ (item: B2BatchItem): boolean =>
      pendingDrafts.has(item.feedbackId))) {
      setError("批次中有尚未同步的手稿，请先核对后再重试。");
      return;
    }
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

  /** 逐条勾选的稿件不受全选待起草影响，新稿必须重新核对。 */
  function toggleAll(): void {
    const next = new Map(selected);
    for (const { item } of draftable) {
      if (checkAll) next.delete(item.feedbackId);
      else next.set(item.feedbackId, item);
    }
    setSelected(next);
  }

  const banner = <>
    {receipt && <div className={styles.receipt}><span role="status">{receipt.message}</span>
          {receipt.undo && <button type="button" className={styles.textButton} disabled={blocked}
            onClick={() => void batch("reopen")}>撤销</button>}
          {receipt.importId && <button type="button" className={styles.textButton} disabled={blocked}
            onClick={() => navigate("pending", 1, { importId: receipt.importId })}>查看刚导入的评价</button>}
        </div>}
        {(error || loadError) && <div className={styles.notice + " " + styles.error} role="alert">{error || loadError}</div>}
  </>;

  return <div ref={pageRoot} className={"b-workspace-page " + styles.page} data-focused={!!task || resolvingLink}>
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
    {mobileDetail && banner}
    <div className={styles.main}>
    <section className={styles.queue} aria-label="评价处理列表" aria-busy={blocked}>
      <div className={styles.tabs} role="group" aria-label="反馈列表">
        {queues.map(/** 计数是本店整个队列的总数，不随临时筛选改变。 */ ({ key, name, count }): ReactElement =>
          <button key={key} type="button" aria-label={name} disabled={blocked} aria-pressed={tab === key}
            onClick={/** 新队列从全部条件的首页开始。 */ (): void => navigate(key, 1, ALL)}>
            {name}<span data-tab={key}>{data ? data[count] ?? 0 : null}</span>
          </button>)}
        <button type="button" className={styles.refresh} disabled={blocked} aria-label="刷新评价列表"
          onClick={/** 重读当前范围。 */ (): void => { void load(tab, page); }}>
          <RefreshCw size={15} aria-hidden="true" className={refreshing ? styles.spinner : undefined} />
        </button>
      </div>
      <ReviewFilters tab={tab} filters={choosing ?? filters} disabled={blocked && !choosing}
        onReturn={returnToList} onChange={changeFilters}>
        {tab === "pending" && (loading || rows.length > 0) ? <button type="button" disabled={blocked}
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
        {batchMode && tab === "pending" && <SelectionToolbar disabled={blocked} eligible={eligible.length} draftable={draftable.length}
          ready={toReview.length} drafts={toDraft.length}
          retry={toDraft.every(/** 仅起草项全部失败时标为重试。 */ (row: QueueRow): boolean => Boolean(row.task?.runError))}
          onToggle={toggleAll}
          onAction={/** 按动作分别提交可处理项。 */ (action: Parameters<typeof batch>[0]): void => { void batch(action); }} />}
        {!mobileDetail && banner}
      </div>
      <div className={styles.list} ref={list}>
      {loading ? <div className={styles.empty} role="status"><LoaderCircle size={20} className={styles.spinner} />正在读取反馈…</div> :
        rows.map(/** 阅读位置与勾选独立。 */ (row: QueueRow, order: number): ReactElement =>
          <FeedbackRow key={row.review.id} review={row.review} index={order} task={row.task} current={order === index}
            batchMode={batchMode} selected={matches(selected, row.item)} draftPending={pendingDrafts.has(row.review.id)}
            disabled={blocked} onToggle={/** 切换所见版本。 */ (): void => toggle(row.item)}
            onOpen={/** 打开或建立当前反馈详情。 */ (): void => {
              if (!wide) beforeDetail();
              void open(row.task?.id, row.review.id);
            }} />)}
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
      position={position} count={data?.total} switching={blocked} onPrevious={previousEntry} onNext={nextEntry}
      onRecord={recorded} onDelivered={delivered}
      onDraftPending={draftPending}
      onActivate={task ? undefined : /** 首项一旦开始操作就固定，后台新评价不能调换输入中的详情。 */ (): void => setTask(current)}
      onReview={/** 详情提交前已串行保存最新草稿。 */ (action, saved, copied, copyUnsynced): Promise<void> =>
        submit(action, { scope: "single", items: [version(saved)] }, saved, copied, copyUnsynced)} /> :
      preview ? <section className={detail.detail} aria-label="评价详情">
        <ReviewHeader title="评价详情" position={position} count={data?.total} switching={blocked}
          onPrevious={previousEntry} onNext={nextEntry} />
        <div className={detail.body}>
          <OriginalReview review={preview} />
          {b2ContentFlag(preview.text) && <p className={styles.reminder}>{b2ContentFlag(preview.text)}</p>}
          <div className={styles.previewActions}>
            <button type="button" disabled={blocked} className={styles.secondary}
              onClick={/** 手写仅创建或读取任务。 */ (): void => { void open(undefined, preview.id); }}>手写回复</button>
            <button type="button" disabled={blocked} className={styles.primary}
              onClick={/** 有明确意图时才调用模型。 */ (): void => { void open(undefined, preview.id, undefined, true); }}>起草回复</button>
          </div>
        </div>
      </section> : (wide || resolvingLink) && <div className={styles.placeholder}><Inbox size={30} aria-hidden />{loading || resolvingLink ? "正在读取评价…" : "暂无评价"}</div>}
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
