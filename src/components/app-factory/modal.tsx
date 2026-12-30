/** 工厂对话框共用原生焦点管理，手机的附件选择面板停靠在底部。 */
import { X } from "lucide-react";
import type { ReactElement, ReactNode } from "react";
import { useModal } from "@/components/merchant-shell/use-modal";
import s from "./workspace.module.css";

/** 点击蒙层或 Escape 统一通知调用者关闭。 */
export function Modal({ children, title, close, anchor }: {
  children: ReactNode; title: string; close: () => void; anchor?: { left: number; top: number };
}): ReactElement {
  const ref = useModal();
  return <dialog ref={ref} aria-label={title} className={s.dialog + (anchor ? " " + s.picker : "")}
    style={anchor} onCancel={close}
    onClick={/** 内部按钮和文本不触发蒙层操作。 */ (event): void => { if (event.target === event.currentTarget) close(); }}>
    <div className={s.col}>
      <div className={s.modalTitle}><h2>{title}</h2><button className={s.icon} type="button" aria-label="关闭"
        onClick={close}><X size={18}/></button></div>
      {children}
    </div>
  </dialog>;
}
