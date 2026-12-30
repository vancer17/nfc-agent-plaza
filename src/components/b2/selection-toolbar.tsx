/** 仅在批量模式展示选择与可执行的操作，数量均指本页会实际处理的评价。 */
import { useEffect, useRef, type ReactElement } from "react";
import styles from "./workspace.module.css";

/** 起草与决定对应两个互斥集合，采用和无需回复只面向同一批已生成稿。 */
interface SelectionProps {
  disabled: boolean;
  eligible: number;
  draftable: number;
  drafts: number;
  ready: number;
  retry: boolean;
  onToggle: () => void;
  onAction: (action: "draft" | "adopt" | "skip") => void;
}

/** 按实际可提交的条数展示动作，无适用稿件时隐藏对应按钮。 */
export function SelectionToolbar({ disabled, eligible, draftable, drafts, ready, retry, onToggle, onAction }: SelectionProps): ReactElement {
  const checked = drafts + ready;
  const all = useRef<HTMLInputElement>(null);
  useEffect(/** 按当前页的选择同步原生复选框的半选状态。 */ (): void => {
    if (all.current) all.current.indeterminate = drafts > 0 && drafts < draftable;
  }, [drafts, draftable]);
  return <div className={styles.toolbar}>
    <div className={styles.selection}>
      <label className={styles.selectAll}><span className={styles.square}>
        <input ref={all} type="checkbox" aria-label="全选待起草" disabled={disabled || !draftable}
          checked={drafts > 0 && drafts === draftable} onChange={onToggle} />
      </span>全选待起草</label>
      <span className={styles.count} aria-live="polite">{checked ? `已选 ${checked} 条` : `可选 ${eligible} 条`}</span>
    </div>
    {checked > 0 && <div className={styles.batchButtons}>
      {drafts > 0 && <button type="button" className={styles.primary} disabled={disabled}
        onClick={/** 只起草无稿项。 */ (): void => onAction("draft")}>
        {retry ? "重试起草" : "批量起草"} ({drafts})
      </button>}
      {ready > 0 && <>
        <button type="button" className={drafts ? styles.secondary : styles.primary} disabled={disabled}
          onClick={/** 采用已勾选且可批量决定的当版稿。 */ (): void => onAction("adopt")}>采用所选 ({ready})</button>
        <button type="button" className={styles.secondary} disabled={disabled}
          onClick={/** 无稿项保留勾选，不参加本次跳过。 */ (): void => onAction("skip")}>无需回复 ({ready})</button>
      </>}
    </div>}
  </div>;
}
