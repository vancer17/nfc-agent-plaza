/** 每条评价只提供一个详情入口。进入批量模式后额外显示所选稿件版本的正文。 */
"use client";

import { ChevronRight, CircleAlert, LoaderCircle, Star } from "lucide-react";
import { useId, type ReactElement } from "react";
import {
  b2BatchState, b2ComplaintSignal, b2ContentFlag, b2ReviewFlag, b2Status, type B2Review, type B2Task,
} from "@/domain/b2/schema";
import { b2ReviewTime } from "./api";
import { RATINGS } from "./score-picker";
import styles from "./feedback-row.module.css";
import shared from "./workspace.module.css";

/** 当前阅读位置和批量勾选互相独立。 */
interface RowProps {
  review: B2Review;
  task?: B2Task;
  index: number;
  current: boolean;
  batchMode: boolean;
  selected: boolean;
  draftPending?: boolean;
  disabled: boolean;
  onToggle: () => void;
  onOpen: () => void;
}

/** 复选框、全选和刷新使用相同的可操作范围。 */
export function canSelectFeedback(state: ReturnType<typeof b2BatchState>): boolean {
  return state === "draft" || state === "adopt";
}

/** 评分独立于核实提示，五星投诉和未评分投诉都正常展示。 */
function Rating({ score }: Pick<B2Review, "score">): ReactElement {
  if (score === null) return <span>无评分</span>;
  return <span className={styles.rating} role="img" aria-label={score + " 星"}>
    {RATINGS.map(/** 暗色星标保留评分上限。 */ (star): ReactElement =>
      <Star size={13} key={star} aria-hidden data-lit={star <= score} />)}
  </span>;
}

/** 整行可打开详情。只对批量操作显示可选性，不把已采用误标为已解决。 */
export function FeedbackRow({
  review, task, index, current, batchMode, selected, draftPending, disabled, onToggle, onOpen,
}: RowProps): ReactElement {
  const status = b2Status(task);
  const risk = task ? b2ReviewFlag(task) : b2ContentFlag(review.text);
  const flag = task?.handlingStatus === "resolved" ? "已解决" : task?.handlingStatus === "in_progress" ? "处理中"
    : risk || (task?.failedComplaint || (status === "failed" && b2ComplaintSignal(review.text)) ? "需跟进" : "");
  const eligibility = b2BatchState(review, task);
  const selectable = !draftPending && canSelectFeedback(eligibility);
  const description = useId();
  const title = "第 " + (index + 1) + " 条反馈";
  const generating = status === "running" || status === "queued";
  const labels = {
    pending: "待起草", ready: eligibility === "single" ? "草稿" : "待审核",
    queued: "等待起草", running: task?.draft ? "正在改写" : "正在起草",
    failed: task?.draft ? "改写失败" : "起草失败",
    adopted: "已采用", skipped: "无需回复", replied: "已回复",
  };
  const reason = draftPending ? "手稿尚未同步" : flag || (status === "failed" && task?.draft ? "改写失败，请单独重试"
    : eligibility === "draft" ? "仅可批量起草" : eligibility === "single" ? "逐条处理" : labels[status]);

  return <article aria-label={title} className={styles.row} data-feedback-id={review.id}
    data-active={current} data-selected={batchMode && selected && selectable}>
    {batchMode && <label className={shared.square}>
      <input type="checkbox" disabled={disabled || !selectable} checked={selected && selectable} aria-label={"选择" + title}
        aria-describedby={description} onChange={onToggle} />
      <span hidden id={description}>{reason}</span>
    </label>}
    <button type="button" className={styles.review} disabled={disabled} aria-pressed={current} onClick={onOpen}>
      <span className={styles.meta}>
        <strong>{review.sourceKind === "platform_review" ? review.sourceLabel :
          review.contentKind === "assisted" ? "店内反馈 · 顾客确认稿" : "店内反馈"}</strong>
        <time dateTime={review.submitted ?? review.importedAt}>{b2ReviewTime(review)}</time>
        <span className={styles.state} data-status={status}>
          {generating && <LoaderCircle size={13} aria-hidden className={shared.spinner} />}{labels[status]}
        </span>
      </span>
      <span className={styles.original}>{review.text}</span>
      <span className={styles.tail}>
        <Rating score={review.score} />
        {flag === "已解决" ? <span className={styles.resolved}>{flag}</span> :
          flag && <span className={styles.flag}><CircleAlert size={13} aria-hidden />{flag}</span>}
        {batchMode ? !selectable && !flag && <span>逐条处理</span> : <ChevronRight size={15} aria-hidden />}
      </span>
      {batchMode && (draftPending || task?.draft) && <span className={styles.reply}>
        {draftPending ? "手稿尚未同步" : task?.draft}
      </span>}
    </button>
  </article>;
}
