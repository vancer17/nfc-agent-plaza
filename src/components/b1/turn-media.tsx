/** B1 本轮附件和原图浏览。仅展示已授权工作区文件，不通过正文或现场分析反推附件。 */
/* eslint-disable @next/next/no-img-element -- 这些同源 URL 按当前经营者身份读取不可公开缓存的归档。 */
"use client";
import { useEffect, useRef, useState, type ReactElement } from "react";
import { ChevronLeft, ChevronRight, Download, FileSpreadsheet, FileText, ImageOff, X, ZoomIn, ZoomOut } from "lucide-react";
import type { WorkspaceItem } from "@/domain/b1/workspace";
import { toFileRef, type FileRef, type SpaceLocation } from "./space-context";
import css from "./turn-media.module.css";

export interface Photo {id:string;title:string;role:string;url:string;downloadUrl:string}
type DisplayItem=Pick<WorkspaceItem,"id"|"title"|"mime"|"url"|"downloadUrl">&{kind?:WorkspaceItem["kind"]};
/** 判断工作区文件是否支持当前图片查看器。 */
function imageMime(item: DisplayItem): boolean {
  return ["image/png", "image/jpeg", "image/webp"].includes(item.mime);
}
/** 按当前门店定位已授权附件，不使用模型给出的地址。 */
export function mediaEndpoint(shopId: string): string {
  return "/api/merchant/shops/" + encodeURIComponent(shopId) + "/diagnosis/workspace";
}
/** 图片身份只来自上传文件或被经营者选入的引用，不能靠标题猜测。 */
function photoOf(item: DisplayItem): Photo {
  return { id: item.id, title: item.title, role: item.kind === "upload" ? "用户原图" : "引用图片",
    url: item.url, downloadUrl: item.downloadUrl };
}
export function AttachmentIcon({name}:{name:string}){
  const Icon=/\.(csv|xlsx?)$/i.test(name)?FileSpreadsheet:FileText;
  return <Icon size={16} aria-hidden/>;
}
export function PhotoButton({photo,onOpen}:{photo:Photo;onOpen:(id:string)=>void}){
  const [failed,setFailed]=useState(false);
  return <button type="button" className={css.thumb} data-photo={photo.id} onClick={()=>onOpen(photo.id)} aria-label={"查看大图："+photo.title} title={photo.title}>
    {failed?<ImageOff aria-label="缩略图未能加载" size={17}/>:<img src={photo.url} alt="" loading="lazy" onError={()=>setFailed(true)}/>}
  </button>;
}
export function PhotoViewer({photos,id,onClose}:{photos:Photo[];id:string;onClose:()=>void}){
  const [current,setCurrent]=useState(id),[zoom,setZoom]=useState(false),[failed,setFailed]=useState(false);
  const dialog=useRef<HTMLDialogElement>(null),stage=useRef<HTMLDivElement>(null),start=useRef<[number,number]|null>(null);
  const index=Math.max(0,photos.findIndex(p=>p.id===current)),photo=photos[index];
  useEffect(()=>{
    const node=dialog.current;
    const trigger=document.activeElement as HTMLElement|null;
    if(node?.showModal)node.showModal();
    else node?.setAttribute("open","");
    const old=document.body.style.overflow;document.body.style.overflow="hidden";
    return ()=>{if(node?.open && node.close)node.close();document.body.style.overflow=old;
      const replacement=Array.from(document.querySelectorAll<HTMLElement>("button[data-photo]")).find(el=>el.dataset.photo===id);
      (trigger?.isConnected && trigger!==document.body?trigger:replacement)?.focus();};
  },[id]);
  function move(offset:number){
    const target=photos[index+offset];if(!target)return;
    setCurrent(target.id);setZoom(false);setFailed(false);
    stage.current?.scrollTo?.(0,0);
  }
  if(!photo)return null;
  return <dialog className={css.viewer} ref={dialog} aria-label="图片查看器" onCancel={e=>{e.preventDefault();onClose();}}
    onKeyDown={e=>{if(e.key==="Escape"){e.preventDefault();onClose();}else if(e.key==="ArrowLeft"){e.preventDefault();move(-1);}else if(e.key==="ArrowRight"){e.preventDefault();move(1);}}}>
    <div className={css.viewerHead}><div><small>{photo.role}{photos.length>1&&" · "+(index+1)+" / "+photos.length}</small><strong>{photo.title}</strong></div>
      <button type="button" aria-label="关闭大图" onClick={onClose} autoFocus><X/></button></div>
    <div className={css.stage} ref={stage} data-zoom={zoom} onTouchStart={e=>{start.current=e.touches.length===1?[e.touches[0].clientX,e.touches[0].clientY]:null;}}
      onTouchMove={e=>{if(e.touches.length!==1)start.current=null;}} onTouchEnd={e=>{const point=start.current;start.current=null;if(!point||zoom||!e.changedTouches.length)return;
        const dx=e.changedTouches[0].clientX-point[0],dy=e.changedTouches[0].clientY-point[1];if(Math.abs(dx)>60 && Math.abs(dx)>Math.abs(dy)*2)move(dx<0?1:-1);}}>
      {failed?<p role="status">图片未能加载。<a href={photo.downloadUrl} download>下载文件</a></p>:
        <img key={photo.id} src={photo.url} alt={photo.title} onError={()=>setFailed(true)}/>}</div>
    <div className={css.tools}>{photos.length>1&&<button type="button" disabled={index<=0} onClick={()=>move(-1)} aria-label="上一张"><ChevronLeft/></button>}
      <button type="button" aria-label={zoom?"适应屏幕":"放大图片"} aria-pressed={zoom} onClick={()=>setZoom(!zoom)}>{zoom?<ZoomOut/>:<ZoomIn/>}</button>
      <a href={photo.downloadUrl} download aria-label="下载图片"><Download/></a>
      {photos.length>1&&<button type="button" disabled={index>=photos.length-1} onClick={()=>move(1)} aria-label="下一张"><ChevronRight/></button>}</div>
  </dialog>;
}
/** 按受理回执中的文件编号读取附件。仅在提交尚未完成时有限重试。 */
export function InputFiles({ shopId, location, ids = [], files = [], active = false, onResolved, resolveFailure, onReselect }: {
  shopId: string; location: SpaceLocation; ids?: string[]; files?: FileRef[]; active?: boolean;
  resolveFailure?: boolean;
  onResolved?: (items: WorkspaceItem[]) => void;
  onReselect?: (files: FileRef[]) => void;
}): ReactElement | null {
  const [loaded,setLoaded]=useState<{key:string;items:WorkspaceItem[];failed?:boolean}>();
  const [opened,setOpened]=useState<string>(),[reload,setReload]=useState(0);
  const query=new URLSearchParams({...location,view:"input-files",ids:ids.join(",")});
  const url=ids.length?mediaEndpoint(shopId)+"?"+query:"";
  useEffect(()=>{
    if(!url)return;
    const controller=new AbortController();
    let timer:number|undefined;
    const delays=[250,750,1500,3000,5000];
    async function read(attempt:number){
      try{
        const response=await fetch(url,{signal:controller.signal,cache:"no-store"});
        if(!response.ok)throw Error();
        const {items}=await response.json() as {items:WorkspaceItem[]};
        if(!Array.isArray(items))throw Error();
        if(controller.signal.aborted)return;
        if(active && items.length<ids.length && attempt<delays.length){
          timer=window.setTimeout(()=>void read(attempt+1),delays[attempt]);return;
        }
        setLoaded({key:url,items});
      }catch{
        if(controller.signal.aborted)return;
        if(active && attempt<delays.length)timer=window.setTimeout(()=>void read(attempt+1),delays[attempt]);
        else setLoaded({key:url,items:[],failed:true});
      }
    }
    void read(0);
    return ()=>{controller.abort();window.clearTimeout(timer);};
  },[url,reload,active,ids.length]);
  const ready=loaded?.key===url?loaded:undefined;
  useEffect(
    /** 追问沿用本条消息已经按当前身份核验的版本，避免再次拉取附件。 */
    (): void => { if (ready && (!ready.failed || resolveFailure)) onResolved?.(ready.items); },
    [ready, onResolved, resolveFailure],
  );
  const optimistic=files.filter(file=>ids.includes(file.id)).map(file=>{
    const base=mediaEndpoint(shopId)+"?"+new URLSearchParams({...location,id:file.id});
    return {id:file.id,title:file.title,mime:file.mime??"",url:base+"&format=preview",downloadUrl:base+"&format=download"};
  });
  const byId=new Map((ready?.items??optimistic).map(item=>[item.id,item]));
  const items:DisplayItem[]=ids.flatMap(id=>{const item=byId.get(id);return item?[item]:[];});
  const photos = items.filter(imageMime).map(photoOf);
  if (!ids.length) return null;
  return <div className={css.inputFiles} aria-label="本条消息的附件" role="group">
    {!!items.length&&<div className={css.historyStrip}>{items.map(item=>imageMime(item)?
      <PhotoButton key={item.id+(ready?"-bound":"-pending")} photo={photoOf(item)} onOpen={setOpened}/>:
      <a className={css.historyFile} key={item.id} href={item.url} target="_blank" rel="noreferrer" title={item.title}>
        <AttachmentIcon name={item.title}/><span>{item.title}</span></a>)}</div>}
    {url&&!ready&&!items.length&&<small role="status">正在读取附件…</small>}
    {ready&&ready.items.length<ids.length&&<span className={css.missing}>{ready.failed?"附件暂时无法读取":"部分附件不可用"} <button type="button" onClick={()=>setReload(n=>n+1)}>重新读取附件</button></span>}
    {onReselect && ready && !!photos.length && <button type="button" className={css.reselect} onClick={
      /** 只用本次查询返回的可见图片，按消息顺序放回输入区，禁止自动发送。 */
      (): void => onReselect(items.filter(imageMime).map(toFileRef))
    }>重新选择图片</button>}
    {opened&&photos.length>0&&<PhotoViewer key={opened} photos={photos} id={opened} onClose={()=>setOpened(undefined)}/>}
  </div>;
}
