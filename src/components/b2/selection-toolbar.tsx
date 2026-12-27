/** 仅在批量模式展示选择与可执行的操作，数量均指本页会实际处理的评价。 */
import { useEffect, useRef } from "react";
import styles from "./workspace.module.css";

interface SelectionProps {
  disabled: boolean;
  eligible: number;
  checked: number;
  drafts: number;
  ready: number;
  retry: boolean;
  onToggle: () => void;
  onAction: (action: "draft" | "adopt" | "skip") => void;
}

export function SelectionToolbar({ disabled, eligible, checked, drafts, ready, retry, onToggle, onAction }: SelectionProps) {
  const all = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (all.current) all.current.indeterminate = checked > 0 && checked < eligible;
  }, [checked, eligible]);
  return <div className={styles.toolbar}>
    <div className={styles.selection}>
      <label className={styles.selectAll}><span className={styles.square}>
        <input ref={all} type="checkbox" aria-label="全选本页可批量处理的反馈" disabled={disabled || !eligible}
          checked={checked > 0 && checked === eligible} onChange={onToggle} />
      </span>全选本页</label>
      <span className={styles.count} aria-live="polite">{checked ? `已选 ${checked} 条` : `可选 ${eligible} 条`}</span>
    </div>
    {checked > 0 && <div className={styles.batchButtons}>
      {drafts > 0 && <button type="button" className={styles.primary} disabled={disabled} onClick={() => onAction("draft")}>
        {retry ? "重试起草" : "批量起草"} ({drafts})
      </button>}
      {ready > 0 && <button type="button" className={drafts ? styles.secondary : styles.primary} disabled={disabled}
        onClick={() => onAction("adopt")}>采用所选 ({ready})</button>}
      <button type="button" className={styles.secondary} disabled={disabled}
        onClick={() => onAction("skip")}>无需回复 ({checked})</button>
    </div>}
  </div>;
}
