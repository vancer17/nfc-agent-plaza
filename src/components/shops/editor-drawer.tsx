/** 门店配置的详情抽屉，利用原生模态对话框支持键盘导航与多层照片编辑。 */
"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { X } from "lucide-react";
import layout from "./catalog-album.module.css";

interface DrawerProps {
  title: string;
  children: ReactNode;
  onDismiss: () => void;
  locked?: boolean;
  footer?: ReactNode;
}

/** 关闭顶层详情后，把焦点交回打开它的对象行或照片。 */
export function EditorDrawer({ title, children, onDismiss, locked = false, footer }: DrawerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const heading = useId();

  useEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => element?.close();
  }, []);

  function dismiss() {
    if (locked) return;
    dialog.current?.close();
    onDismiss();
  }

  return <dialog ref={dialog} className={layout.drawer} aria-labelledby={heading}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); dismiss(); }}
    onClick={(event) => { if (event.target === dialog.current) dismiss(); }}>
    <div className={layout.sheet}>
      <header className={layout.drawerHead}>
        <h2 id={heading}>{title}</h2>
        <button className={layout.iconButton} type="button" disabled={locked} aria-label="关闭详情" onClick={dismiss}><X size={18} /></button>
      </header>
      <div className={layout.drawerBody}>{children}</div>
      <footer className={layout.drawerFoot}>
        {footer}
        <button type="button" className="b-button-secondary" disabled={locked} onClick={dismiss}>完成</button>
      </footer>
    </div>
  </dialog>;
}
