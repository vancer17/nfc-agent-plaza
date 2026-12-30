/** B1 资料详情、附件选择和报告预览共用的面板与模态框。 */
"use client";

import {createContext, useEffect, useRef, type ReactElement, type ReactNode} from "react";
import {ArrowLeft, X} from "lucide-react";
import styles from "./diagnosis.module.css";

export interface ReportPreview {title:string; url:string; excel:boolean}
export const ReportPreviewContext = createContext<((report:ReportPreview)=>void) | null>(null);

/** 宽屏详情嵌在会话旁，附件选择和窄屏详情由原生模态框处理焦点和 Escape。 */
export function DetailPane({title,onClose,onBack,children,wide,report=false,busy=false,picker}:{
  picker?: "compact" | "desktop";
  title:string; onClose:()=>void; onBack?:()=>void; children:ReactNode; wide:boolean; report?:boolean; busy?:boolean;
}): ReactElement {
  const dialog=useRef<HTMLDialogElement>(null);
  const closeButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const node=dialog.current;
    if(!node)return;
    if(wide)node.show();else node.showModal();
    return ()=>node.close();
  },[wide]);
  const contentKey = picker ? "pick" : title;
  useEffect(
    /** 切换内容后焦点回到关闭按钮，旋转屏幕保留选择与搜索位置。 */
    (): void => { closeButton.current?.focus({preventScroll:true}); }, [wide,contentKey],
  );
  return <dialog ref={dialog} data-b1-panel className={styles.detailPane} data-wide={wide} data-report={report} data-picker={picker}
    aria-labelledby="b1-detail-title" onCancel={event=>{event.preventDefault();if(!busy)onClose();}}
    onKeyDown={event=>{if(wide && event.key==="Escape" && !busy){event.preventDefault();onClose();}}}
    onClick={event=>{
      if(wide||busy||event.target!==event.currentTarget)return;
      const rect=event.currentTarget.getBoundingClientRect();
      if(event.clientX<rect.left||event.clientX>rect.right||event.clientY<rect.top||event.clientY>rect.bottom)onClose();
    }}>
    <header className={styles.detailHeading}>
      {onBack && <button type="button" onClick={onBack} disabled={busy} aria-label="返回资料空间"><ArrowLeft size={17}/></button>}
      <h2 id="b1-detail-title">{title}</h2>
      <button type="button" ref={closeButton} onClick={onClose} disabled={busy}
        aria-label={report?"关闭报告预览":"关闭资料面板"}><X size={18}/></button>
    </header>
    <div className={styles.detailBody} key={contentKey}>{children}</div>
  </dialog>;
}
