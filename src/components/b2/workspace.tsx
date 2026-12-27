/** 评价回复的分页反馈队列。服务端提供当前页的真实反馈与任务，审核按版本提交，详情按需加载。 */
"use client";

import { useRouter } from "next/navigation";
import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { Inbox, LoaderCircle, RefreshCw, Settings2, Store } from "lucide-react";
import {
  B2_PAGE_SIZE, b2CanBatch, b2Status, type B2ReviewInput, type B2ShopOption, type B2Task, type B2Workspace as WorkspaceData,
} from "@/domain/b2/schema";
import { MerchantPageHeader } from "@/components/merchant-dashboard/page-header";
import { b2Request } from "./api";
import { PreferencesDialog } from "./preferences-dialog";
import { FeedbackRow } from "./feedback-row";
import { TaskEditor } from "./task-editor";
import styles from "./workspace.module.css";

/** 工作区会随门店切换重新挂载。深链仅在当前门店下打开。 */
interface WorkspaceProps {
  shop: B2ShopOption;
  shops: B2ShopOption[];
  initialTaskId?: string;
  initialFeedbackId?: string;
}

/** 两个分页队列共用同一审核接口。 */
type Tab = "pending" | "history";
/** 短期保留本次审核回执。撤销使用服务器返回的版本，不能覆盖其他人的后续修改。 */
interface Receipt {
  message: string;
  undo?: Pick<B2ReviewInput, "scope" | "items">;
}

/** 以当前已展示的草稿和任务版本为准，避免把后台更新的新稿当成本次选择。 */
function version({ id, revision, draftVersion }: B2Task): B2ReviewInput["items"][number] {
  return { id, revision, draftVersion };
}

/** 根据任务编号恢复详情，或对没有任务的顾客反馈执行幂等创建。 */
async function readTask(shopId: string, taskId?: string, feedbackId?: string, signal?: AbortSignal): Promise<B2Task> {
  const result = taskId
    ? await b2Request<{ task: B2Task }>("/api/b2/tasks/" + encodeURIComponent(taskId), { signal })
    : await b2Request<{ task: B2Task }>("/api/b2/tasks", {
      method: "POST", body: JSON.stringify({ shopId, mode: "feedback", feedbackId }), signal,
    });
  if (result.task.shopId !== shopId || result.task.review.sourceKind !== "internal_feedback") {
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
  const [autoGenerate, setAutoGenerate] = useState(false);
  const [preferences, setPreferences] = useState(false);
  const [selected, setSelected] = useState(new Map<string, number>());
  const [receipt, setReceipt] = useState<Receipt>();
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(true);
  const [busy, setBusy] = useState(false);
  const request = useRef<AbortController | null>(null);
  const live = useRef(true);
  const all = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLElement>(null);
  const page = data?.page ?? 1;
  const pages = Math.max(1, Math.ceil((data?.total ?? 0) / B2_PAGE_SIZE));
  const history = tab === "history";
  const rows = new Map(data?.tasks.map(/** 反馈顺序由服务端决定。 */ (entry): [string, B2Task] => [entry.review.id, entry]));
  const eligible = history ? [] : data?.tasks.filter(b2CanBatch) ?? [];
  const checked = eligible.filter(/** 仅提交用户已看过的版本。 */ (entry): boolean => selected.get(entry.id) === entry.revision);
  const checkAll = checked.length > 0 && checked.length === eligible.length;
  const blocked = busy || refreshing;
  const loading = !data && refreshing;

  useEffect(/** 部分选中时，原生复选框展示中间状态。 */ (): void => {
    if (all.current) all.current.indeterminate = checked.length > 0 && !checkAll;
  }, [checked.length, checkAll]);

  /** 较迟完成的旧请求不能覆盖切页和审核后的队列。空白末页自动回退。 */
  const load = useCallback(async (target: Tab, number: number, quiet = false): Promise<void> => {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    if (!quiet) setRefreshing(true);
    try {
      /** 所有筛选和分页都交由服务端按当前经营者门店执行。 */
      function getPage(index: number): Promise<WorkspaceData> {
        const query = new URLSearchParams({ shop: shop.id, tab: target, page: String(index) });
        return b2Request<WorkspaceData>("/api/b2/workspace?" + query, { signal: controller.signal });
      }
      let result = await getPage(number);
      const last = Math.max(1, Math.ceil(result.total / B2_PAGE_SIZE));
      if (result.page > last && !controller.signal.aborted) result = await getPage(last);
      if (controller.signal.aborted || !live.current) return;
      setSelected(/** 翻页由显式导航清空，后台仅剔除已失效的勾选。 */ (previous): Map<string, number> => {
        const next = new Map<string, number>();
        for (const entry of result.tasks) {
          if (previous.get(entry.id) === entry.revision && b2CanBatch(entry)) next.set(entry.id, entry.revision);
        }
        return next;
      });
      setTab(target);
      setData(result);
      if (!quiet) setError("");
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "暂时无法读取反馈，请刷新重试。");
    } finally {
      if (!controller.signal.aborted) setRefreshing(false);
    }
  }, [shop.id]);

  /** 详情按需挂载。已排队、生成中、失败或有历史稿件的任务不自动重复请求。 */
  const open = useCallback(async (id?: string, feedbackId?: string, signal?: AbortSignal): Promise<void> => {
    setBusy(true);
    setError("");
    try {
      const current = await readTask(shop.id, id, feedbackId, signal);
      if (!live.current || signal?.aborted) return;
      setAutoGenerate(!id && Boolean(feedbackId) && b2Status(current) === "pending" && !current.draftVersion);
      setTask(current);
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
      if (initialTaskId || initialFeedbackId) void open(initialTaskId, initialFeedbackId, controller.signal);
    });
    return /** 切店时中止原有读请求。 */ (): void => {
      live.current = false;
      controller.abort();
      request.current?.abort();
    };
  }, [initialFeedbackId, initialTaskId, load, open]);

  const processing = data?.tasks.some(/** 调度、重试和执行中均需及时刷新。 */ (entry): boolean => Boolean(entry.run || entry.automation));
  useEffect(/** 正在编辑时由详情独立轮询，避免列表刷新干扰本地编辑。 */ (): (() => void) | undefined => {
    if (!data || task || preferences || blocked) return;
    const timer = setInterval(/** 有后台任务时缩短更新间隔，隐藏标签页暂停。 */ (): void => {
      if (!document.hidden) void load(tab, page, true);
    }, processing ? 3000 : 30000);
    return /** 离开当前页停止轮询。 */ (): void => clearInterval(timer);
  }, [data, task, preferences, blocked, load, tab, page, processing]);

  const signature = data && JSON.stringify([data.pendingCount, data.historyCount, ...data.tasks.map(b2Status)]);
  const previous = useRef<string | undefined>(undefined);
  useEffect(/** 工作区从等待起草转为可审核时一并更新导航。 */ (): void => {
    if (previous.current !== undefined && previous.current !== signature) notifyTasks();
    previous.current = signature;
  }, [signature]);

  /** 切换列表或分页前清空本页选择和已有操作回执。 */
  function navigate(target: Tab, number: number): void {
    setSelected(new Map());
    setReceipt(undefined);
    if (number !== page) list.current?.scrollIntoView?.({ block: "start" });
    void load(target, number);
  }

  /** 收到编辑回执时同步列表可见正文。抽屉关闭后重新核对服务端队列。 */
  const update = useCallback((next: B2Task): void => {
    if (!live.current || next.shopId !== shop.id) return;
    setTask(next);
    setData(/** 只修改本页已有的同一条任务。 */ (current): WorkspaceData | undefined => current && ({
      ...current, tasks: current.tasks.map(/** 忽略过时的编辑回执。 */ (entry): B2Task =>
        entry.id === next.id && next.revision >= entry.revision ? next : entry),
    }));
  }, [shop.id]);

  /** 关闭后恢复列表地址，并读取后台刚完成的起草、登记和审核结果。 */
  function dismiss(): void {
    setTask(undefined);
    address(shop.id);
    void load(tab, page);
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
      const message = action === "adopt" ? `已采纳 ${count} 条，未发送。` : action === "skip" ?
        `已将 ${count} 条标为无需回复。` : task ? "已移回待确认。" : "已撤销本次操作。";
      setReceipt({ message, undo: action === "reopen" ? undefined : { scope: body.scope, items: tasks.map(version) } });
      setSelected(/** 保留未参与单条审核的其他勾选。 */ (current): Map<string, number> => {
        const remaining = new Map(current);
        for (const entry of tasks) remaining.delete(entry.id);
        return remaining;
      });
      dismiss();
    } finally {
      if (live.current) setBusy(false);
    }
  }

  /** 列表级错误直接显示在工具栏下方，版本冲突时重新读取可审核范围。 */
  async function batch(action: B2ReviewInput["action"]): Promise<void> {
    const selection = action === "reopen" ? receipt?.undo : { scope: "batch" as const, items: checked.map(version) };
    if (!selection?.items.length || blocked) return;
    try {
      await submit(action, selection);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "审核未完成，请重试。");
      void load(tab, page, true);
    }
  }

  /** 切换单条反馈选择时记住审核依据的版本。 */
  function toggle(entry: B2Task): void {
    const next = new Map(selected);
    if (next.get(entry.id) === entry.revision) next.delete(entry.id);
    else next.set(entry.id, entry.revision);
    setSelected(next);
  }

  return <div className={"b-workspace-page " + styles.page}>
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
      </div>
    </MerchantPageHeader>
    <section ref={list} className={styles.main} aria-label="评价处理列表">
      <div className={styles.tabs} role="group" aria-label="反馈列表">
        <button type="button" disabled={blocked} aria-pressed={!history} onClick={/** 返回待确认。 */ (): void =>
          navigate("pending", 1)}>待确认 {data?.pendingCount ?? ""}</button>
        <button type="button" disabled={blocked} aria-pressed={history} onClick={/** 读取历史审核快照。 */ (): void =>
          navigate("history", 1)}>历史记录</button>
        <button type="button" className={styles.refresh} disabled={blocked} aria-label="刷新评价列表"
          onClick={/** 保留有效选择并同步当前页。 */ (): void => { void load(tab, page); }}>
          <RefreshCw size={15} aria-hidden="true" className={refreshing ? styles.spinner : undefined} />刷新
        </button>
      </div>
      <div className={styles.reviewActions}>
        {Boolean(eligible.length) && <div className={styles.toolbar}>
          <label className={styles.selectAll}><span className={styles.square}>
            <input ref={all} type="checkbox" aria-label="全选本页可批量处理的反馈" disabled={blocked} checked={checkAll}
              onChange={/** 只选择当前页符合审核条件的条目。 */ (): void =>
                setSelected(checkAll ? new Map() : new Map(eligible.map(/** 记录所选版本。 */ (entry): [string, number] => [entry.id, entry.revision])))} />
          </span>全选<span className={styles.wide}>本页</span></label>
          <span className={styles.count}>{checked.length ? `已选 ${checked.length} 条` : `可选 ${eligible.length} 条`}</span>
          <button type="button" className={styles.secondary} disabled={!checked.length || blocked}
            onClick={/** 将所选反馈归为无需回复。 */ (): void => { void batch("skip"); }}>无需回复</button>
          <button type="button" className={styles.primary} disabled={!checked.length || blocked}
            onClick={/** 审核草稿，不发送回复。 */ (): void => { void batch("adopt"); }}>
            {checked.length && !checkAll ? "采用所选" : "全部采用"}{checked.length ? ` (${checked.length})` : ""}
          </button>
        </div>}
        {receipt && <div className={styles.receipt}><span role="status">{receipt.message}</span>
          {receipt.undo && <button type="button" className={styles.textButton} disabled={blocked}
            onClick={/** 仅撤销最后一次操作。 */ (): void => { void batch("reopen"); }}>撤销</button>}
        </div>}
        {error && <div className={styles.notice + " " + styles.error} role="alert">{error}</div>}
      </div>
      {loading ? <div className={styles.empty} role="status"><LoaderCircle size={20} className={styles.spinner} />正在读取反馈…</div> :
        data?.feedbacks.map(/** 每条反馈只在点击更多时才挂载编辑抽屉。 */ (review, index): ReactElement => {
          const entry = rows.get(review.id);
          return <FeedbackRow key={review.id} review={review} index={index} task={entry} history={history}
            selected={!!entry && checked.includes(entry)} disabled={blocked} onToggle={toggle}
            onOpen={/** 打开已有任务或按当前反馈创建唯一任务。 */ (): void => { void open(entry?.id, review.id); }} />;
        })}
      {data && !data.feedbacks.length && !error && <div className={styles.empty}>
        <Inbox size={24} aria-hidden="true" />{history ? "暂无历史记录" : "暂无待确认的回复"}
      </div>}
      {pages > 1 && <nav className={styles.pagination} aria-label="反馈分页">
        <button type="button" className={styles.secondary} disabled={blocked || page <= 1}
          onClick={/** 上一页。 */ (): void => navigate(tab, page - 1)}>上一页</button>
        <span>第 {page} / {pages} 页</span>
        <button type="button" className={styles.secondary} disabled={blocked || page >= pages}
          onClick={/** 下一页。 */ (): void => navigate(tab, page + 1)}>下一页</button>
      </nav>}
    </section>
    {task && <TaskEditor task={task} onTask={update} onDismiss={dismiss} autoGenerate={autoGenerate}
      onReview={/** 详情提交前已串行保存最新草稿。 */ (action, current): Promise<void> =>
        submit(action, { scope: "single", items: [version(current)] })} />}
    {data && preferences && <PreferencesDialog shopId={shop.id} shopName={shop.name} preferences={data.preferences}
      onClose={/** 放弃偏好修改。 */ (): void => setPreferences(false)}
      onSaved={/** 保存后同步门店的后台起草状态。 */ (): void => { setPreferences(false); void load(tab, page); }} />}
  </div>;
}
