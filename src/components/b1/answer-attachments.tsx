/** 正文引用、按上下文分组的展示图，以及同一归档版本的预览和下载。 */
"use client";

import {createContext,useContext,useEffect,useRef,useState,type MouseEvent,type ReactNode} from "react";
import {ChevronLeft,ChevronRight,Download,Expand,FileSpreadsheet,FileText,Globe,Image as ImageIcon,X} from "lucide-react";
import type {WorkspaceItem} from "@/domain/b1/workspace";
import {imageMime,photoOf,type Photo,type TurnMedia} from "./turn-media";
import {isPicturePath,type AttachmentRef} from "./answer-layout";
import css from "./answer-attachments.module.css";
import reportCss from "./report-card.module.css";

type Opened={photos:Photo[];id:string}|{file:WorkspaceItem};
interface MediaContext {
  manifest?:TurnMedia; archiving:boolean; failed:boolean;
  retrying:readonly string[];errors:readonly string[];reportPaths?:readonly string[];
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
function fileDetails(item:WorkspaceItem,path:string){
  const extension=path.match(/\.([a-z0-9]+)$/i)?.[1].toUpperCase();
  if(!Number.isFinite(item.size))return extension;
  const size=item.size<1024?item.size+" B":item.size<1048576?Math.ceil(item.size/1024)+" KB":(item.size/1048576).toFixed(1)+" MB";
  return [extension,size].filter(Boolean).join(" · ");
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
  return <a className={css.inline} href={item.url} target="_blank" rel="noreferrer" onClick={e=>intercept(e,()=>media.open({file:item}))}>
    <FileIcon item={item}/>{children||reference.label}</a>;
}
function DeliveryFile({entry}:{entry:AttachmentRef}){
  const media=useMedia(),item=lookup(media.manifest,entry.path);
  if(media.reportPaths?.includes(entry.path)||(!media.reportPaths&&/\.(html?|xlsx)$/i.test(entry.path)))
    return <div className={css.deliveryRef}><InlineAttachment reference={entry}/></div>;
  if(!item)return <div className={css.unavailableFile}><FileText size={19} aria-hidden/><Unavailable reference={entry}/></div>;
  const name=displayFileName(item,entry),caption=meaningfulName(entry.label);
  return <div className={css.fileCard}><a className={css.fileBody} href={item.url} target="_blank" rel="noreferrer" aria-label={caption||name}
    onClick={e=>intercept(e,()=>media.open({file:{...item,title:name}}))}><span className={css.fileIcon}><FileIcon size={21} item={item}/></span>
    <span className={css.fileInfo}><strong title={name}>{name}</strong><small>{caption&&caption!==name&&caption+" · "}{fileDetails(item,entry.path)}</small></span></a>
    {item.downloadUrl&&<a className={css.fileDownload} href={item.downloadUrl} download aria-label={"下载 "+(caption||name)}><Download size={17} aria-hidden/></a>}</div>;
}
function Exhibition({entries}:{entries:AttachmentRef[]}){
  const media=useMedia();
  const photos:Photo[]=[],unavailable:AttachmentRef[]=[];
  for(const entry of entries){
    const item=lookup(media.manifest,entry.path);
    if(!item){unavailable.push(entry);continue;}
    if(imageMime(item)&&!photos.some(photo=>photo.id===item.id))photos.push(photoOf(item,entry.label));
  }
  const pending=!photos.length&&!media.manifest&&!media.failed;
  return <figure className={css.figure} aria-label="回答展示图">
    {photos.length>0?<GalleryFrame photos={photos}/>:pending&&<div className={css.frame} role="status">{media.archiving?"正在归档图片…":"正在核对图片…"}</div>}
    {!pending&&unavailable.map(entry=><div key={entry.path} className={css.gap}><Unavailable reference={entry}/></div>)}
  </figure>;
}
/** 取得首张真实图片后才创建选择状态，缺项补齐时仍以稳定的文件版本 id 定位当前张。 */
function GalleryFrame({photos}:{photos:Photo[]}){
  const media=useMedia();
  const [selected,setSelected]=useState(photos[0].id),[broken,setBroken]=useState("");
  const index=Math.max(0,photos.findIndex(photo=>photo.id===selected)),current=photos[index];
  function change(index:number){setSelected(photos[index].id);setBroken("");}
  return <><button className={css.frame} data-photo={current.id} type="button" aria-label={"查看大图："+current.title}
      onClick={()=>media.open({photos,id:current.id})}>{broken===current.id?<span>图片暂未加载，点击查看原图</span>:
        // eslint-disable-next-line @next/next/no-img-element -- 已授权的固定版本媒体，使用原始宽高比。
        <img key={current.id} src={current.url} alt={current.title} loading="lazy" onError={()=>setBroken(current.id)}/>}
      <span className={css.expand} aria-hidden><Expand size={15}/></span></button>
    <figcaption className={css.caption}>
      {photos.length>1&&<button type="button" aria-label="上一张展示图" disabled={!index} onClick={()=>change(index-1)}><ChevronLeft size={17}/></button>}
      <span aria-live="polite">{photos.length>1&&(index+1)+" / "+photos.length+" · "}{current.title}</span>
      {photos.length>1&&<button type="button" aria-label="下一张展示图" disabled={index===photos.length-1} onClick={()=>change(index+1)}><ChevronRight size={17}/></button>}
    </figcaption></>;
}
export function AttachmentBlock({entries}:{entries:AttachmentRef[]}){
  const {manifest}=useMedia();
  const parts:ReactNode[]=[];
  let group:AttachmentRef[]=[];
  const ids=new Set<string>();
  function flush(){
    if(group.length)parts.push(<Exhibition key={group[0].path} entries={group}/>);
    group=[];
  }
  for(const entry of entries){
    const item=lookup(manifest,entry.path);
    if(item&&ids.has(item.id))continue;
    if(item)ids.add(item.id);
    if(item?imageMime(item):isPicturePath(entry.path)){group.push(entry);continue;}
    flush();parts.push(<DeliveryFile key={entry.path} entry={entry}/>);
  }
  flush();return <>{parts}</>;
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
