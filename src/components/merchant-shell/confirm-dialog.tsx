/** 商户工作台高影响操作确认。由业务组件提供后果说明与明确的确认动词。 */
"use client";

import { useId, type ReactNode } from "react";
import { useModal } from "./use-modal";
import styles from "./dialogs.module.css";

/** 保持取消在前，防止打开时按 Enter 意外执行删除或暂停。 */
interface ConfirmProps {
  title: string;
  children: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
}

/** 在当前编辑层之上确认，取消时保留原表单和焦点。 */
export function ConfirmDialog({ title, children, confirmLabel, onConfirm, onCancel }: ConfirmProps) {
  const ref = useModal();
  const id = useId();
  return <dialog ref={ref} className={styles.confirm} aria-labelledby={id} aria-describedby={id + "-body"}
    onCancel={/** 拦截原生关闭，防止同时关闭后方抽屉。 */ event => {
      event.preventDefault();
      event.stopPropagation();
      onCancel();
    }}>
    <h2 id={id}>{title}</h2>
    <div id={id + "-body"}>{children}</div>
    <div className={styles.foot}>
      <button className="b-button-secondary" type="button" onClick={onCancel}>取消</button>
      <button className={styles.danger} type="button" onClick={onConfirm}>{confirmLabel}</button>
    </div>
  </dialog>;
}
