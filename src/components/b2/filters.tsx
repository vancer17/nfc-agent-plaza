/** 回复状态直接切换。来源、时间和星级在按钮旁暂存，只有应用后才进入服务端查询。 */
import { ArrowLeft, ListFilter, X } from "lucide-react";
import { useId, useLayoutEffect, useRef, useState, type ReactElement, type ReactNode } from "react";
import { REVIEW_PLATFORM_PRESETS } from "@/config/review-platforms";
import { b2PlatformSchema, type B2Filters } from "@/domain/b2/schema";
import { RATINGS } from "./score-picker";
import styles from "./workspace.module.css";

const sources = [
  ...REVIEW_PLATFORM_PRESETS.filter(/** 只显示可导入的平台。 */ (entry): boolean => b2PlatformSchema.safeParse(entry.id).success),
  { id: "internal_feedback", name: "店内反馈" },
];
const periods = { "1": "近 24 小时", "7": "近 7 天", "30": "近 30 天" };
const stars = [...RATINGS].reverse().map(String).concat("none");
const pending = { pending: "待起草", busy: "起草中", ready: "待审核", failed: "起草失败" };
const history = { adopted: "已采用", replied: "已回复", skipped: "无需回复" };
const statuses = { pending, history, follow: { ...pending, ...history } };

interface FilterProps {
  filters: B2Filters;
  tab: keyof typeof statuses;
  disabled: boolean;
  onChange: (filters: B2Filters) => void;
  onReturn: () => void;
  children: ReactNode;
}

/** 使用按钮和列表的实际尺寸，空间不足时向上或向右展开。 */
function position(panel: HTMLElement, button: HTMLElement, queue: HTMLElement): void {
  const rect = button.getBoundingClientRect();
  const list = queue.getBoundingClientRect();
  const pad = 9;
  const gap = 8;
  const width = Math.min(300, window.innerWidth - 2 * pad, (list.width || window.innerWidth) - 12);
  panel.style.width = width + "px";
  const height = panel.scrollHeight + 2;
  const down = window.innerHeight - rect.bottom - gap - pad;
  const up = rect.top - gap - pad;
  const mid = rect.left + rect.width / 2;
  const side = Math.max(up, down) < height && window.innerWidth - rect.right > width + gap + pad;
  const above = !side && down < height && up > down;
  const maxHeight = side ? window.innerHeight - 2 * pad : above ? up : down;
  const x = side ? rect.right + gap : Math.max(list.left + 6, Math.min(mid - width / 2, list.right - width - 6));
  const y = side ? Math.max(pad, Math.min(rect.top + (rect.height - height) / 2, window.innerHeight - pad - height))
    : above ? rect.top - gap - Math.min(height, up) : rect.bottom + gap;
  panel.style.left = x + "px";
  panel.style.top = y + "px";
  panel.style.maxHeight = Math.max(0, maxHeight) + "px";
  panel.dataset.side = side ? "right" : above ? "above" : "below";
  panel.style.setProperty("--arrow", (side ? rect.top + rect.height / 2 - y : mid - x) + "px");
}

/** 星级与无评分共用同一多选和摘要文案。 */
function rating(value: string): string {
  return value === "none" ? "无评分" : value + " 星";
}

/** 使用非模态浮层，点击外部时保留原点击行为，允许立即切换评价或继续编辑。 */
export function ReviewFilters({ filters, tab, disabled, onChange, onReturn, children }: FilterProps): ReactElement {
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLElement>(null);
  const id = useId();
  const [draft, setDraft] = useState<B2Filters>();
  const opened = !!draft;
  const selected = draft?.scores?.split(",") ?? [];
  const { status, days, scope, source, scores } = filters;
  const summary = [
    scope === "auto" ? "跟随起草偏好" : scores?.split(",").map(rating).join("、"),
    days && periods[days], sources.find(/** 沿用来源下拉的名称。 */ (entry): boolean => entry.id === source)?.name,
  ].filter(Boolean).join(" · ");

  useLayoutEffect(/** 只在浮层存在时观察按钮位置和外部交互。 */ (): (() => void) | undefined => {
    const node = panel.current;
    const button = trigger.current;
    const queue = button?.closest("section");
    if (!opened || !node || !button || !queue) return;
    /** 页面滚动、尺寸变化时重新贴近触发按钮。 */
    function place(): void {
      if (node && button && queue) position(node, button, queue);
    }
    /** 点按钮由按钮本身切换，防止关闭后立即重新打开。 */
    function dismiss(event: Event): void {
      if (event.target instanceof Node && !node?.contains(event.target) && !button?.contains(event.target)) setDraft(undefined);
    }
    /** 键盘关闭后回到触发按钮。 */
    function escape(event: KeyboardEvent): void {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setDraft(undefined);
      button?.focus({ preventScroll: true });
    }
    place();
    node.focus({ preventScroll: true });
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(place) : undefined;
    for (const item of [queue, button, node]) observer?.observe(item);
    document.addEventListener("pointerdown", dismiss, true);
    document.addEventListener("focusin", dismiss, true);
    document.addEventListener("keydown", escape);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return /** 卸载和切店时移除监听。 */ (): void => {
      observer?.disconnect();
      document.removeEventListener("pointerdown", dismiss, true);
      document.removeEventListener("focusin", dismiss, true);
      document.removeEventListener("keydown", escape);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [opened]);

  /** 手动选择与跟随门店偏好互斥，未勾选表示不限星级。 */
  function changeStar(value: string): void {
    const next = selected.includes(value) ? selected.filter(/** 取消单个评分。 */ (item): boolean => item !== value) : [...selected, value];
    setDraft({ ...draft, scope: undefined, scores: next.join(",") || undefined });
  }

  if (filters.importId) return <div className={styles.bar}>
    <button type="button" disabled={disabled} onClick={onReturn}><ArrowLeft size={15} aria-hidden />返回列表</button>
    <strong>本次导入</strong>{children}
  </div>;

  return <>
    <div className={styles.bar}>
      <select aria-label="回复状态" disabled={disabled} value={status ?? ""}
        onChange={/** 回复状态独立于面板即时切换。 */ (event): void =>
          onChange({ ...filters, status: (event.target.value || undefined) as B2Filters["status"] })}>
        <option value="">全部状态</option>
        {Object.entries(statuses[tab]).map(/** 当前队列可用的回复状态。 */ ([key, label]): ReactElement =>
          <option key={key} value={key}>{label}</option>)}
      </select>
      <button type="button" ref={trigger} aria-expanded={opened} aria-haspopup="dialog" aria-controls={opened ? id : undefined}
        aria-disabled={disabled} data-active={!!summary}
        onClick={/** 每次展开都从已应用条件重新开始。 */ (): void => {
          if (!disabled) setDraft(opened ? undefined : filters);
        }}><ListFilter size={15} aria-hidden />{summary ? "已筛选" : "筛选"}</button>
      {children}
    </div>
    {summary && <div className={styles.summary}>
      <span>{summary}</span>
      <button type="button" disabled={disabled} onClick={/** 清除面板条件，保留独立状态。 */ (): void => onChange({ status })}>
        <X size={14} aria-hidden />清除
      </button>
    </div>}
    {draft && <section role="dialog" aria-label="筛选评价" id={id} ref={panel} tabIndex={-1} className={styles.popup}>
      <div className={styles.fields}>
        <div className={styles.selectors}>
          <select aria-label="来源" value={draft.source ?? ""}
            onChange={/** 暂存来源。 */ (event): void =>
              setDraft({ ...draft, source: (event.target.value || undefined) as B2Filters["source"] })}>
            <option value="">全部来源</option>
            {sources.map(/** 取平台配置或店内反馈。 */ (entry): ReactElement =>
              <option key={entry.id} value={entry.id}>{entry.name}</option>)}
          </select>
          <select aria-label="评价时间" value={draft.days ?? ""}
            onChange={/** 时间窗口由服务端计算。 */ (event): void =>
              setDraft({ ...draft, days: (event.target.value || undefined) as B2Filters["days"] })}>
            <option value="">全部时间</option>
            {Object.entries(periods).map(/** 提交天数。 */ ([value, label]): ReactElement =>
              <option key={value} value={value}>{label}</option>)}
          </select>
        </div>
        <div className={styles.heading}>星级
          <button type="button" aria-pressed={!draft.scope && !selected.length}
            onClick={/** 不限定星级。 */ (): void => setDraft({ ...draft, scores: undefined, scope: undefined })}>全部星级</button>
        </div>
        <div role="group" aria-label="评价星级" className={styles.stars}>
          {stars.map(/** 未评分的评价可与星级组合。 */ (value): ReactElement =>
            <button key={value} type="button" aria-pressed={selected.includes(value)}
              onClick={/** 暂存选择。 */ (): void => changeStar(value)}>{rating(value)}</button>)}
        </div>
        {tab === "pending" && <label className={styles.auto}>
          <input type="checkbox" checked={draft.scope === "auto"}
            onChange={/** 清空手动星级。 */ (event): void =>
              setDraft({ ...draft, scope: event.target.checked ? "auto" : undefined, scores: undefined })} />
          跟随门店自动起草偏好
        </label>}
      </div>
      <footer>
        <button type="button" onClick={/** 只重置临时条件。 */ (): void => setDraft({ status })}>重置</button>
        <button className={styles.apply} type="button" onClick={/** 应用后焦点返回筛选按钮。 */ (): void => {
          setDraft(undefined);
          trigger.current?.focus({ preventScroll: true });
          onChange(draft);
        }}>应用筛选</button>
      </footer>
    </section>}
  </>;
}
