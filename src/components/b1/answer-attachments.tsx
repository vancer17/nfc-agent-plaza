/** 正文文件链接的预览、下载与归档状态。 */
"use client";

import {createContext,useContext,useEffect,useRef,type MouseEvent,type ReactNode} from "react";
import {Download,FileSpreadsheet,FileText,Globe,Image as ImageIcon,X} from "lucide-react";
import type {WorkspaceItem} from "@/domain/b1/workspace";
import {imageMime,photoOf,type Photo,type TurnMedia} from "./turn-media";
import type {AttachmentRef} from "./answer-layout";
import css from "./answer-attachments.module.css";
import reportCss from "./report-card.module.css";

type Opened={photos:Photo[];id:string}|{file:WorkspaceItem};
interface MediaContext {
  manifest?:TurnMedia; archiving:boolean; failed:boolean;
  retrying:readonly string[];errors:readonly string[];
  refresh:()=>void;retry:(path:string)=>void;open:(opened:Opened)=>void;
}
export const AnswerMedia=createContext<MediaContext|null>(null);
function useMedia(){
  const state=useContext(AnswerMedia);
  if(!state)throw Error("Missing answer media context");
  return state;
}
function lookup(manifest:TurnMedia|undefined,path:string){return manifest?.links.find(link=>link.path===path)?.item;}
function FileIcon({item,size=16}:{item:WorkspaceItem;size?:number}){
  if(/\.(xlsx|csv)$/i.test(item.title)||item.mime==="text/csv")return <FileSpreadsheet size={size} aria-hidden/>;
  if(item.mime==="text/html")return <Globe size={size} aria-hidden/>;
  return <FileText size={size} aria-hidden/>;
}
function meaningfulName(value:string){
  const name=value.split(/[\\/]/).at(-1)?.trim()||"";
  const generated=/^(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-f0-9]{32,64})(?:[-_.\s]|$)/i;
  return name&&!generated.test(name)?name:undefined;
}
function displayFileName(item:WorkspaceItem,reference:AttachmentRef){
  return meaningfulName(item.title)||meaningfulName(reference.label)||meaningfulName(reference.path)||"分析文件";
}
function Unavailable({reference,children}:{reference:AttachmentRef;children?:ReactNode}){
  const media=useMedia(),{path,label}=reference;
  const gap=media.manifest?.gaps.find(row=>row.path===path);
  const state=gap?"未归档":media.archiving?"正在归档":media.failed?"暂时无法核对":media.manifest?"暂无可核对版本":"正在核对";
  return <span className={css.unavailable}>{children||label}<small title={gap?.reason}> · {state}</small>
    {gap?<button type="button" aria-label={"重新核对 "+label} disabled={media.retrying.includes(path)} onClick={()=>media.retry(path)}>
      {media.retrying.includes(path)?"核对中…":"重新核对"}</button>:
      !media.archiving&&(media.manifest||media.failed)?<button type="button" aria-label={"刷新 "+label} onClick={media.refresh}>刷新</button>:null}
    {media.errors.includes(path)&&<small role="status">未能完成核对</small>}</span>;
}
function intercept(event:MouseEvent<HTMLAnchorElement>,open:()=>void){
  if(event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey)return;
  event.preventDefault();open();
}
export function InlineAttachment({reference,children}:{reference:AttachmentRef;children?:ReactNode}){
  const media=useMedia(),item=lookup(media.manifest,reference.path);
  if(!item)return <Unavailable reference={reference}>{children}</Unavailable>;
  if(imageMime(item)){
    function open(){
      if(!item)return;
      const unsigned=media.manifest?.links.flatMap(link=>link.item&&imageMime(link.item)&&
        (link.item.kind==="upload")===(item.kind==="upload")?[photoOf(link.item,link.item.id===item.id?reference.label:link.item.title)]:[])??[];
      const photos=[...new Map(unsigned.map(photo=>[photo.id,photo])).values()];
      media.open({photos,id:item.id});
    }
    return <button type="button" className={css.inline} data-photo={item.id} aria-label={(item.kind==="upload"?"查看原图：":"查看图片：")+reference.label}
      onClick={open}><ImageIcon aria-hidden/>{children||reference.label}</button>;
  }
  return <a className={css.inline} href={item.url} target="_blank" rel="noreferrer" onClick={e=>intercept(e,()=>media.open({file:{...item,title:displayFileName(item,reference)}}))}>
    <FileIcon item={item}/>{children||reference.label}</a>;
}
export function FilePreview({item,onClose}:{item:WorkspaceItem;onClose:()=>void}){
  const ref=useRef<HTMLDialogElement>(null);
  useEffect(()=>{
    const dialog=ref.current,trigger=document.activeElement as HTMLElement|null;
    if(dialog?.showModal)dialog.showModal();else dialog?.setAttribute("open","");
    return ()=>{if(dialog?.open)dialog.close?.();if(trigger?.isConnected)trigger.focus({preventScroll:true});};
  },[]);
  return <dialog ref={ref} className={reportCss.preview} aria-label="文件预览" onCancel={e=>{e.preventDefault();onClose();}}>
    <header><strong>{item.title}</strong>{item.downloadUrl&&<a href={item.downloadUrl} download aria-label={"下载 "+item.title}><Download size={16}/></a>}
      <button type="button" aria-label="关闭文件预览" onClick={onClose} autoFocus><X size={18}/></button></header>
    <iframe title={item.title} src={item.url} sandbox={item.mime==="text/html"&&item.kind==="result"?"allow-scripts":""} referrerPolicy="no-referrer"/></dialog>;
}
export type OpenedAttachment=Opened;
