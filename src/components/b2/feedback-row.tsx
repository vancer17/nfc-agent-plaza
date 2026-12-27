/** 评价列表按当前可处理的状态提供操作。历史显示采用或人工登记时的正文快照。 */
"use client";

import { Copy, LoaderCircle, Star } from "lucide-react";
import { useId, useState, type ReactElement } from "react";
import {
  b2BatchState, b2ContentFlag, b2ReviewFlag, b2Status,
  type B2Review, type B2ReviewInput, type B2Task,
} from "@/domain/b2/schema";
import { copyText } from "@/lib/clipboard";
import { b2Request, b2Time } from "./api";
import styles from "./feedback-row.module.css";
import shared from "./workspace.module.css";

/** 批量和单条处理共用反馈与任务版本，由工作区统一提交决定。 */
interface RowProps {
  review: B2Review;
  task?: B2Task;
  index: number;
  history: boolean;
  batchMode: boolean;
  selected: boolean;
  disabled: boolean;
  onToggle: () => void;
  onOpen: () => void;
  onDecision: (action: B2ReviewInput["action"]) => void;
  onDraft: () => void;
  onCopied: (task: B2Task) => void;
}

/** 只复制商家已采用的那一版。记录失败不影响本机剪贴板，也不代为登记实际回复。 */
function CopyAdopted({ task, disabled, onCopied }: Pick<RowProps, "disabled" | "onCopied"> & { task: B2Task }): ReactElement {
  const [copying, setCopying] = useState(false);
  const [notice, setNotice] = useState("");

  async function copy(): Promise<void> {
    const snapshot = task.decision?.draft || task.draft;
    const draftVersion = task.decision?.draftVersion ?? task.draftVersion;
    setCopying(true);
    setNotice("");
    try {
      if (!await copyText(snapshot)) {
        setNotice("请选中回复正文手动复制。");
        return;
      }
      setNotice("已复制回复");
      try {
        const result = await b2Request<{ task: B2Task }>("/api/b2/tasks/" + encodeURIComponent(task.id), {
          method: "PATCH", body: JSON.stringify({ action: "copied", revision: task.revision, draftVersion }),
        });
        onCopied(result.task);
      } catch {
        setNotice("已复制回复，复制记录未同步。");
      }
    } finally {
      setCopying(false);
    }
  }

  return <>
    {notice && <span role="status" className={styles.notice}>{notice}</span>}
    <button type="button" className={shared.secondary} disabled={disabled || copying} onClick={() => void copy()}>
      <Copy size={14} aria-hidden="true" />复制回复
    </button>
  </>;
}

/** 需要核实、仍在生成、改写未成功的记录只能在详情里逐条处理。 */
export function FeedbackRow(props: RowProps): ReactElement {
  const { review, task, index, history, batchMode, selected, disabled, onToggle, onOpen, onDecision, onDraft, onCopied } = props;
  const status = b2Status(task);
  const flag = history ? "" : task ? b2ReviewFlag(task) : b2ContentFlag(review.text);
  const eligibility = b2BatchState(review, task);
  const blocked = eligibility === "blocked";
  const batch = !history && batchMode;
  const description = useId();
  const title = `第 ${index + 1} 条反馈`;
  const generating = status === "running" || status === "queued";
  const failed = status === "failed";
  const draft = history ? (task?.repliedDraft || task?.decision?.draft || task?.draft) : task?.draft;
  const labels = {
    pending: "待起草", ready: "待审核", queued: "等待起草", running: draft ? "正在改写" : "正在起草",
    failed: draft ? "改写失败，请单独重试" : "起草失败",
    adopted: "已采用", skipped: "无需回复", replied: "已人工回复",
  };

  /** 详情入口只出现一次，无任务时也可直接手写或单独起草。 */
  function actions(): ReactElement {
    const detail = (label: string) => <button type="button" className={shared.secondary} disabled={disabled}
      aria-haspopup="dialog" onClick={onOpen}>{label}</button>;
    if (history) return <>
      {status !== "replied" && <button type="button" className={shared.textButton} disabled={disabled}
        onClick={() => onDecision("reopen")}>移回待处理</button>}
      {detail("查看详情")}
      {status === "adopted" && task && draft && <CopyAdopted task={task} disabled={disabled} onCopied={onCopied}
        key={task.decision?.at} />}
    </>;
    if (flag) return detail("去核实");
    if (blocked) return detail(failed ? "查看并重试" : "查看详情");
    return <>
      <button type="button" className={shared.secondary} disabled={disabled} onClick={() => onDecision("skip")}>无需回复</button>
      {eligibility === "adopt" ? <>
        {detail("编辑")}
        <button type="button" className={shared.primary} disabled={disabled} onClick={() => onDecision("adopt")}>采用</button>
      </> : <>
        {detail("手写回复")}
        <button type="button" className={shared.primary} disabled={disabled} onClick={onDraft}>{failed ? "重新起草" : "起草回复"}</button>
      </>}
    </>;
  }

  return <article aria-label={title} className={styles.row} data-feedback-id={review.id}
    data-batch={batch} data-selected={batch && selected && !blocked}>
    {batch && <label className={shared.square}>
      <input type="checkbox" disabled={disabled || blocked} checked={selected && !blocked} aria-label={"选择" + title}
        aria-describedby={blocked ? description : undefined} onChange={onToggle} />
    </label>}
    <div className={styles.body}>
      <div className={shared.meta}>
        {review.score !== null ? <span className={shared.rating}><Star size={13} aria-hidden="true" />{review.score} 星</span>
          : <span>无评分</span>}
        <span>{review.sourceKind === "platform_review" ? review.sourceLabel :
          review.contentKind === "assisted" ? "店内反馈 · 顾客确认稿" : "店内反馈"}</span>
        {review.pointLabel && <span>{review.pointLabel}</span>}
        {review.itemName && <span>{review.itemName}</span>}
        {review.submitted && <time dateTime={review.submitted}>{b2Time(review.submitted)}</time>}
        <span className={styles.state} id={description}>
          {flag && <span className={shared.flag}>{flag}</span>}
          {(!flag || generating || failed) && <span className={history ? shared.done : failed ? shared.failed : undefined}>
            {generating && <LoaderCircle size={13} aria-hidden="true" className={shared.spinner} />}{labels[status]}
          </span>}
        </span>
      </div>
      <p className={styles.original}>{review.text}</p>
      {status !== "skipped" && draft && <div className={styles.reply}>
        <span>{history ? "回复" : failed || generating ? "原稿" : "拟回复"}</span><p>{draft}</p>
      </div>}
      {!batch && <div className={styles.actions}>{actions()}</div>}
    </div>
  </article>;
}
