/** 回复列表中的单条真实反馈。待确认页直接展示可审核正文，历史页展示登记时的快照。 */
"use client";

import { CircleAlert, Ellipsis, LoaderCircle, Star } from "lucide-react";
import type { ReactElement } from "react";
import { b2CanBatch, b2ReviewFlag, b2Status, type B2Review, type B2Task } from "@/domain/b2/schema";
import { b2Time } from "./api";
import styles from "./workspace.module.css";

/** 行操作按反馈编号打开详情，批量选择只允许可审核的当前版本。 */
interface RowProps {
  review: B2Review;
  task?: B2Task;
  index: number;
  history: boolean;
  selected: boolean;
  disabled: boolean;
  onToggle: (task: B2Task) => void;
  onOpen: () => void;
}

/** 列表和抽屉沿用同一份业务状态，缺少草稿时给出当前步骤。 */
export function FeedbackRow({ review, task, index, history, selected, disabled, onToggle, onOpen }: RowProps): ReactElement {
  const status = b2Status(task);
  const flag = !history && task ? b2ReviewFlag(task) : "";
  const eligible = !history && task && b2CanBatch(task);
  const title = `第 ${index + 1} 条反馈`;
  const summary = status === "replied" ? "已人工回复" : status === "adopted" ? "已采纳" : status === "skipped" ? "无需回复" : "";
  const pending = status === "failed" ? "起草失败" : status === "running" ? "正在起草" : status === "queued" ? "等待起草" : "待起草";
  const draft = history ? (task?.repliedDraft || task?.decision?.draft || task?.draft) : task?.draft;

  return <article aria-label={title} className={styles.row} data-selected={selected} data-history={history}>
    {!history && (eligible && task ? <label className={styles.square}>
      <input type="checkbox" disabled={disabled} checked={selected} aria-label={"选择" + title}
        onChange={/** 切换单条反馈的选择状态。 */ (): void => onToggle(task)} />
    </label> : <span className={styles.indicator} aria-hidden="true">
      {flag || status === "failed" ? <CircleAlert size={17} /> :
        (status === "running" || status === "queued") && <LoaderCircle size={16} className={styles.spinner} />}
    </span>)}
    <div className={styles.body}>
      <div className={styles.meta}>
        {review.score !== null && <span className={styles.rating}><Star size={13} aria-hidden="true" />{review.score} 星</span>}
        <span>{review.pointLabel || review.sourceLabel}</span>
        {review.itemName && <span>{review.itemName}</span>}
        {review.submitted && <time dateTime={review.submitted}>{b2Time(review.submitted)}</time>}
        {flag && <span className={styles.flag}>{flag}</span>}
        {summary && <span className={styles.done}>{summary}</span>}
        <button type="button" className={styles.more} aria-label={title + "更多操作"} aria-haspopup="dialog" title="更多操作"
          onClick={onOpen} disabled={disabled}><Ellipsis size={20} aria-hidden="true" /></button>
      </div>
      <p className={styles.originalText}>{review.text}</p>
      {status !== "skipped" && draft && <div className={styles.reply}>
        <span>{history ? "回复" : "拟回复"}</span><p>{draft}</p>
      </div>}
      {!history && status !== "ready" && <span className={styles.pending} data-error={status === "failed"}>{pending}</span>}
    </div>
  </article>;
}
