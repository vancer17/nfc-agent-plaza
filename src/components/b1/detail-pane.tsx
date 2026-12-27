"use client";

import {createContext, useEffect, useRef, type ReactNode} from "react";
import {ArrowLeft, X} from "lucide-react";
import styles from "./diagnosis.module.css";

export interface ReportPreview {title:string; url:string; excel:boolean}
export const ReportPreviewContext = createContext<((report:ReportPreview)=>void) | null>(null);

/** 宽屏嵌在会话旁边；内容区变窄时使用原生模态框处理焦点和 Escape。 */
export function DetailPane({title,onClose,onBack,children,wide,report=false,busy=false}:{
  title:string; onClose:()=>void; onBack?:()=>void; children:ReactNode; wide:boolean; report?:boolean; busy?:boolean;
}) {
  const dialog=useRef<HTMLDialogElement>(null);
  const closeButton=useRef<HTMLButtonElement>(null);
  useEffect(()=>{
    const node=dialog.current;
    if(!node)return;
    if(wide)node.show();else node.showModal();
    return ()=>node.close();
  },[wide]);
  useEffect(()=>{closeButton.current?.focus({preventScroll:true});},[wide,title]);
  return <dialog ref={dialog} data-b1-panel className={styles.detailPane} data-wide={wide} data-report={report}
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
    <div className={styles.detailBody} key={title}>{children}</div>
  </dialog>;
}
