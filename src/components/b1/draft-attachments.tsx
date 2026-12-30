/** B1 提问草稿中的待上传和已选文件。这里展示店主的选择，助手的实际引用由业务事件确认。 */
/* eslint-disable @next/next/no-img-element -- 草稿原件与私有文件预览直接使用受授权的 URL。 */
"use client";

import {useEffect,useLayoutEffect,useRef,useState,type ReactElement} from "react";
import {AlertCircle,ImageOff,LoaderCircle,RotateCw,X} from "lucide-react";
import {pendingOriginal,type PendingFile} from "./composer-uploads";
import {AttachmentIcon,PhotoViewer,mediaEndpoint,type Photo} from "./turn-media";
import type {FileRef,SpaceLocation} from "./space-context";
import css from "./turn-media.module.css";

/** 文件版本与本次选择时的相对顺序。 */
export interface DraftFile extends FileRef {
  order?: number;
  /** 旧追问已有这个版本，经营者从原消息重新选入后才会附上画面。 */
  reselected?: boolean;
}

/** 旧追问的原件引用只用于核对原始范围。经营者仍可从原消息主动附图。 */
export function inheritedPreview(file: DraftFile, inheritedIds?: readonly string[]): boolean {
  return Boolean(!file.reselected && inheritedIds?.includes(file.id) && draftPhoto(file));
}

/** 文件类型由文件名提示，实际解码和校验由工作台处理。 */
function FileLabel({ name }: { name: string }): ReactElement {
  const type = name.match(/\.([a-z0-9]{1,8})$/i)?.[1].toUpperCase() ?? "文件";
  return <>
    <span className={css.fileIcon} data-type={type}><AttachmentIcon name={name}/></span>
    <span className={css.fileLabel}><strong>{name}</strong><span aria-hidden>{type}</span></span>
  </>;
}

type Entry={kind:"saved";file:DraftFile}|{kind:"pending";file:PendingFile};

/** 缩略图与本轮发送共用类型判断。只有旧草稿或上传中的原件缺少媒体类型时才按扩展名预判。 */
export function draftPhoto(file: Pick<FileRef, "mime" | "title">): boolean {
  return file.mime ? file.mime.startsWith("image/") : /\.(png|jpe?g|webp)$/i.test(file.title);
}

/** 已上传和待上传的图片共用预览入口。 */
function isPhoto(entry: Entry): boolean {
  return draftPhoto(entry.kind === "saved" ? entry.file : { title: entry.file.name });
}

function PendingPhoto({job}:{job:PendingFile}){
  const ref=useRef<HTMLImageElement>(null);
  useEffect(()=>{
    let url:string|undefined,active=true;
    void pendingOriginal(job.id).then(file=>{
      if(!active || !file || !ref.current || !URL.createObjectURL)return;
      url=URL.createObjectURL(file);ref.current.src=url;
    });
    return ()=>{active=false;if(url)URL.revokeObjectURL(url);};
  },[job.id]);
  return <img ref={ref} alt="" onError={e=>{e.currentTarget.hidden=true;}}/>;
}

interface Props {
  files:DraftFile[];jobs:PendingFile[];shopId:string;getLocation:()=>SpaceLocation;
  inheritedIds?: string[];
  onRemove:(id:string)=>void;onCancel:(id:string)=>void;onRetry:(id:string)=>void;
}
/** 一条草稿按用户选择顺序展示附件，排队与已上传的条目共用同一位置。 */
export function DraftAttachments({files,jobs,shopId,getLocation,onRemove,onCancel,onRetry,inheritedIds}:Props): ReactElement | null {
  const tray = useRef<HTMLDivElement>(null);
  const count = files.length + jobs.length;
  const previous = useRef(count);
  useLayoutEffect(
    /** 追加时让最新附件进入可视区域。异步上传完成和移除不打断手动横向浏览。 */
    (): void => {
      if (tray.current && previous.current > 0 && count > previous.current) {
        tray.current.scrollLeft = tray.current.scrollWidth;
      }
      previous.current = count;
    }, [count],
  );
  const [view,setView]=useState<{id:string;photos:Photo[]}>();
  const [thumbnailErrors,setThumbnailErrors]=useState<string[]>([]);
  const resources=useRef<string[]>([]);
  const generation=useRef(0);
  useEffect(()=>()=>{
    generation.current++;
    resources.current.forEach(url=>URL.revokeObjectURL(url));
  },[]);
  function close(){
    generation.current++;
    setView(undefined);
    resources.current.forEach(url=>URL.revokeObjectURL(url));resources.current=[];
  }
  const entries:Entry[]=[
    ...files.map(file=>({kind:"saved" as const,file})),
    ...jobs.map(file=>({kind:"pending" as const,file})),
  ].sort((a,b)=>(a.file.order??0)-(b.file.order??0));

  function previewUrl(file:FileRef){
    if(file.url)return file.url;
    return mediaEndpoint(shopId)+"?"+new URLSearchParams({...getLocation(),id:file.id,format:"preview"});
  }
  async function open(id:string){
    const request=++generation.current,local:string[]=[];
    const candidates=await Promise.all(entries.filter(isPhoto).map(async(entry):Promise<Photo|undefined>=>{
      if(entry.kind==="saved"){
        const url=previewUrl(entry.file);
        const download=new URL(url,window.location.href);download.searchParams.set("format","download");
        return {id:entry.file.id,title:entry.file.title,role:"草稿图片",url,downloadUrl:download.toString()};
      }
      const file=await pendingOriginal(entry.file.id);
      if(!file || !URL.createObjectURL)return;
      const url=URL.createObjectURL(file);local.push(url);
      return {id:entry.file.id,title:file.name,role:"草稿图片",url,downloadUrl:url};
    }));
    const photos=candidates.filter((p):p is Photo=>!!p);
    if(request!==generation.current || !photos.some(p=>p.id===id)){
      local.forEach(url=>URL.revokeObjectURL(url));return;
    }
    resources.current.forEach(url=>URL.revokeObjectURL(url));resources.current=local;
    setView({id,photos});
  }
  if(!entries.length && !view)return null;
  return <><div ref={tray} className={css.tray} aria-label="本轮所选资料" role="group">
    {entries.map(
      /** 按草稿顺序呈现单个条目的预览、重试、移除或取消操作。 */
      (entry: Entry): ReactElement => {
      const saved=entry.kind==="saved"?entry.file:undefined,job=entry.kind==="pending"?entry.file:undefined;
      const id=entry.file.id,name=saved?.title??job!.name,picture=isPhoto(entry);
      const preview = saved && inheritedPreview(saved, inheritedIds);
      const duplicate = saved && files.some(
        /** 同名不同版本的原件加上版本标记，普通缩略图保持画面完整。 */
        (other: DraftFile): boolean => other.title === name && other.id !== id,
      );
      return <div className={css.draftItem} key={entry.file.order??id} data-attachment={id}>
        {picture?<button type="button" className={css.draftThumb} data-photo={id} aria-label={"预览 "+name} title={name} onClick={()=>void open(id)}>
          {saved?(thumbnailErrors.includes(id)?<ImageOff size={17}/>:<img src={previewUrl(saved)} alt=""
            onError={()=>setThumbnailErrors(list=>list.includes(id)?list:[...list,id])}/>):<PendingPhoto job={job!}/>}
        </button>:saved?<a className={css.draftFile} href={previewUrl(saved)} target="_blank" rel="noreferrer" title={name}>
          <FileLabel name={name}/></a>:
          <span className={css.draftFile} title={name}><FileLabel name={name}/></span>}
        {preview ? <small className={css.version}>仅预览</small> :
          duplicate && saved?.version && <small className={css.version}>v{saved.version}</small>}
        {job&&!job.error&&<span className={css.uploadMark} role="status" aria-label={"正在上传 "+name}><LoaderCircle size={13}/></span>}
        {job?.error&&<button type="button" className={css.retryUpload} onClick={()=>onRetry(id)}
          aria-label={"重试上传 "+name} title={job.error}><RotateCw size={12}/>重试</button>}
        <button type="button" className={css.remove} onClick={
          /** 仅取消本次附带，不会删除已明确保存的原件。 */
          (): void => saved ? onRemove(id) : onCancel(id)
        } aria-label={(saved?"移除 ":"取消上传 ")+name} title={saved?"从本轮移除":"取消上传"}><X size={13} strokeWidth={2.5} aria-hidden/></button>
      </div>;
    })}
  </div>{jobs.some(job=>job.error)&&<div className={css.uploadErrors} role="status">{jobs.filter(job=>job.error).map(job=>
    <span key={job.id}><AlertCircle size={12}/>{job.name}：{job.error}</span>)}</div>}
  {view&&<PhotoViewer key={view.id} id={view.id} photos={view.photos} onClose={close}/>}</>;
}
