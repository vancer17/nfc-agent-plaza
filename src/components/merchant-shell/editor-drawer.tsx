/** 商户工作台的详情与编辑抽屉。编辑状态由调用方持有，只有应用操作可以向上提交。 */
"use client";

import { useId, type ReactNode } from "react";
import { X } from "lucide-react";
import { useModal } from "./use-modal";
import { useUnloadWarning } from "./use-unsaved-guard";
import styles from "./dialogs.module.css";

/** 只读详情不传 onApply，编辑表单可声明上传锁、离开保护与局部校验结果。 */
interface DrawerProps {
  title: string;
  children: ReactNode;
  onDismiss: () => void;
  onApply?: () => void;
  locked?: boolean;
  dirty?: boolean;
  footer?: ReactNode;
  error?: string;
  applyLabel?: string;
  cancelLabel?: string;
  closeLabel?: string;
}

/** 关闭、取消和 Esc 均放弃局部修改，校验失败时保持抽屉与表单挂载。 */
export function EditorDrawer({
  title, children, onDismiss, onApply, locked = false, dirty = false, error, footer,
  applyLabel = "应用到草稿", cancelLabel, closeLabel = "关闭详情",
}: DrawerProps) {
  const dialog = useModal();
  const heading = useId();
  useUnloadWarning(dirty || locked);

  /** 上传期间不允许关闭，避免暂存文件脱离当前编辑对象。 */
  function dismiss(): void {
    if (!locked) onDismiss();
  }

  return <dialog ref={dialog} className={styles.drawer} aria-labelledby={heading}
    onCancel={/** Esc 仅关闭顶层。 */ event => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
    onClick={/** 不把从内部拖至遮罩的文本选择误判为放弃编辑。 */ event => {
      if (event.target === dialog.current && !dirty) dismiss();
    }}>
    <div className={styles.sheet}>
      <header className={styles.head}>
        <h2 id={heading}>{title}</h2>
        <button type="button" className="b-icon-button" disabled={locked} aria-label={closeLabel} onClick={dismiss}><X size={18} /></button>
      </header>
      <div className={styles.body}>{children}</div>
      {error && <p role="alert" className={styles.error}>{error}</p>}
      <footer className={styles.foot}>
        {footer && <div className={styles.extra}>{footer}</div>}
        <button type="button" className="b-button-secondary" disabled={locked} onClick={dismiss}>{cancelLabel ?? (onApply ? "取消" : "关闭")}</button>
        {onApply && <button type="button" className="b-button-primary" disabled={locked} onClick={onApply}>{applyLabel}</button>}
      </footer>
    </div>
  </dialog>;
}
