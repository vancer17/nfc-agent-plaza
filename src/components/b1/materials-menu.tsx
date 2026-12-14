/** 为当前诊断补资料和独立查表的入口。原生对话框负责浮层、焦点和 Escape。 */
"use client";

import {useEffect, useId, useRef, useState, type KeyboardEvent} from "react";
import {Camera, ImagePlus, MapPin, FileSpreadsheet, Paperclip, Plus, Table2, X} from "lucide-react";
import styles from "./materials-menu.module.css";

export function MaterialsMenu({onMeasure,onUpload,onWorkbook,onCamera,onAlbum,onMap,onReviews,onPin}:{
  onMeasure:()=>void; onUpload:()=>void; onWorkbook?:()=>void; onCamera:()=>void;onAlbum:()=>void;onMap:()=>void;onReviews?:()=>void;onPin?:()=>void;
}) {
  const id=useId();
  const trigger=useRef<HTMLButtonElement>(null);
  const menu=useRef<HTMLDialogElement>(null);
  const [open,setOpen]=useState(false);

  function position(){
    const node=menu.current,button=trigger.current;
    if(!node?.open||!button)return;
    if(window.matchMedia("(max-width: 639px)").matches){
      node.style.removeProperty("left");node.style.removeProperty("top");return;
    }
    const anchor=button.getBoundingClientRect();
    const gap=8, height=node.offsetHeight;
    const above=anchor.top-height-gap;
    const top=above>=gap?above:Math.min(anchor.bottom+gap,window.innerHeight-height-gap);
    node.style.top=Math.max(gap,top)+"px";
    node.style.left=Math.max(gap,Math.min(anchor.left,window.innerWidth-node.offsetWidth-gap))+"px";
  }
  useEffect(()=>{
    if(!open)return;
    window.addEventListener("resize",position);
    window.addEventListener("scroll",position,true);
    return ()=>{
      window.removeEventListener("resize",position);
      window.removeEventListener("scroll",position,true);
    };
  },[open]);
  function show(){
    const node=menu.current;if(!node||node.open)return;
    node.showModal();position();setOpen(true);
  }
  function select(action:()=>void){
    menu.current?.close();action();
  }
  function navigate(e:KeyboardEvent<HTMLDivElement>){
    if(!["ArrowDown","ArrowUp","Home","End"].includes(e.key))return;
    const items=Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    const index=items.indexOf(document.activeElement as HTMLButtonElement);
    const next=e.key==="Home"?0:e.key==="End"?items.length-1:(index+(e.key==="ArrowDown"?1:-1)+items.length)%items.length;
    e.preventDefault();items[next]?.focus();
  }
  return <>
    <button type="button" ref={trigger} className={styles.trigger} aria-haspopup="dialog" aria-expanded={open}
      aria-controls={id} onClick={show}><Plus size={16} aria-hidden/>添加资料</button>
    <dialog id={id} ref={menu} aria-label="添加资料" className={styles.popup} onClose={()=>setOpen(false)}
      onClick={e=>{
        if(e.target!==e.currentTarget)return;
        const r=e.currentTarget.getBoundingClientRect();
        if(e.clientX<r.left||e.clientX>r.right||e.clientY<r.top||e.clientY>r.bottom)e.currentTarget.close();
      }}>
      <header className={styles.sheetHeader}><strong>添加资料</strong><button type="button" aria-label="关闭添加资料" onClick={()=>menu.current?.close()}><X size={18}/></button></header>
      <div role="menu" aria-label="经营资料操作" onKeyDown={navigate}>
        <div role="group" aria-label="用于当前诊断"><p aria-hidden>用于当前诊断</p>
          <button type="button" role="menuitem" onClick={()=>select(onCamera)}><Camera size={18}/><span>拍摄门店现场</span></button>
          <button type="button" role="menuitem" onClick={()=>select(onAlbum)}><ImagePlus size={18}/><span>选择门店照片</span></button>
          <button type="button" role="menuitem" onClick={()=>select(onMap)}><MapPin size={18}/><span>调查门店周边</span></button>
          {onPin&&<button type="button" role="menuitem" onClick={()=>select(onPin)}><MapPin size={18}/><span>标注本次门店位置</span></button>}
          {onReviews&&<button type="button" role="menuitem" onClick={()=>select(onReviews)}><FileSpreadsheet size={18}/><span>导入顾客评价<small>CSV / XLSX · 评价内容或逐条评分，另可含门店、来源和日期</small></span></button>}
          <button type="button" role="menuitem" onClick={()=>select(onMeasure)}><Table2 size={18}/><span>填写两期经营数据</span></button>
          <button type="button" role="menuitem" onClick={()=>select(onUpload)}><Paperclip size={18}/><span>上传经营表<small>CSV / XLSX · 最大 1 MB · 仅读取首张工作表</small></span></button>
        </div>
        {onWorkbook&&<div role="group" aria-label="单独分析报表"><p aria-hidden>单独分析报表</p>
          <button type="button" role="menuitem" onClick={()=>select(onWorkbook)}><FileSpreadsheet size={18}/><span>仅分析这张表<small>新建独立的单表分析会话</small></span></button>
        </div>}
      </div>
    </dialog>
  </>;
}
