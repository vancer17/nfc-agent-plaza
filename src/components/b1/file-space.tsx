/** 门店资料浏览、会话引用与经营笔记；权限和产物版本由服务端确定。 */
"use client";

import {useEffect,useRef,useState,type ReactElement} from "react";
import {ArrowLeft,Check,ChevronRight,Database,Download,FileChartColumn,FileSpreadsheet,FileText,FolderOpen,ImageIcon,NotebookPen,Paperclip,Search,Upload} from "lucide-react";
import type { NoteCaptureState } from "@/domain/b1/history";
import type {WorkspaceItem} from "@/domain/b1/workspace";
import {FieldEvidenceList} from "./field-evidence";
import {acceptedFiles,uploadWorkspaceFile} from "./workspace-upload";
import {requestUuid,toFileRef,type FileRef,type SpaceRequest} from "./space-context";
import styles from "./file-space.module.css";

const labels={upload:"上传文件",note:"经营笔记",result:"分析成果",process:"过程文件"} as const;
type Category=keyof typeof labels;
type Scope="all"|"session"|"shop";
type NoteSource={text:string;at:string|null;sessionId:string|null;turnId:string|null};
type Note={sources?:NoteSource[];id:string;title:string;body:string;revision:number;sourceText?:string;sourceSessionId?:string;sourceTurnId?:string;workspaceFileId?:string};
type Choice=(items:FileRef[])=>void;
const time=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
function modified(timestamp:string){
  const date=new Date(timestamp);return Number.isNaN(date.valueOf())?"":time.format(date);
}
function size(bytes:number){return bytes<1024?bytes+" B":bytes<1024*1024?Math.ceil(bytes/1024)+" KB":(bytes/(1024*1024)).toFixed(1)+" MB";}
function locationQuery(request:SpaceRequest){
  return new URLSearchParams(request.sessionId?{sessionId:request.sessionId}:request.draftId?{draftId:request.draftId}:{});
}
async function json<T>(url:string,options?:RequestInit):Promise<T>{
  const response=await fetch(url,{cache:"no-store",...options});
  const body=await response.json().catch(()=>null);
  if(!response.ok||!body)throw new Error(body?.error||"资料读取失败，请重试。");return body as T;
}
function reason(error:unknown){return error instanceof Error?error.message:"操作未完成，请重试。";}
function ItemIcon({item,size}:{item:WorkspaceItem;size:number}){
  if(item.kind==="note")return <NotebookPen size={size}/>;
  if(item.mime.startsWith("image/"))return <ImageIcon size={size}/>;
  if(/\.(csv|xlsx)$/i.test(item.title))return <FileSpreadsheet size={size}/>;
  return item.kind==="result"?<FileChartColumn size={size}/>:<FileText size={size}/>;
}
function FileRow({item,onClick,checked}:{item:WorkspaceItem;onClick:()=>void;checked?:boolean}){
  return <button type="button" className={styles.row} onClick={onClick} aria-pressed={checked} data-picked={checked}>
    <span className={styles.icon} data-kind={item.kind}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {item.mime.startsWith("image/")?<img src={item.url} alt="" loading="lazy"/>:<ItemIcon item={item} size={21}/>}
    </span>
    <span className={styles.rowText}><strong>{item.title}</strong><small>{labels[item.kind]} · {item.scope==="shop"?"当前门店":"本次会话"} · {modified(item.updatedAt)}</small></span>
    {checked===undefined?<ChevronRight size={15}/>:<span className={styles.check} aria-hidden>{checked&&<Check size={13}/>}</span>}
  </button>;
}
function TextPreview({item}:{item:WorkspaceItem}){
  const [text,setText]=useState(""),[error,setError]=useState("");
  useEffect(()=>{
    const controller=new AbortController();
    fetch(item.url,{signal:controller.signal,cache:"no-store",headers:{Range:"bytes=0-65535"}}).then(async res=>{
      if(!res.ok)throw new Error("无法打开文件预览。");
      const file=await res.blob();return file.slice(0,65536).text();
    }).then(s=>{if(!controller.signal.aborted)setText(s);}).catch(e=>{if(!controller.signal.aborted)setError(reason(e));});
    return ()=>controller.abort();
  },[item.url]);
  return error?<p role="alert">{error}</p>:<pre className={styles.textPreview}>{text||"正在读取预览…"}{item.size>65536&&"\n…（仅预览前 64 KB）"}</pre>;
}
function noteMsgLink(note:Pick<Note,"sourceSessionId"|"sourceTurnId">){
  if(!note.sourceSessionId||typeof window==="undefined")return null;
  const url=new URL(window.location.href);url.searchParams.set("sessionId",note.sourceSessionId);url.searchParams.delete("draft");
  url.hash=note.sourceTurnId?"b1-turn-"+encodeURIComponent(note.sourceTurnId):"";return url.pathname+url.search+url.hash;
}
function NotePreview({endpoint,item}:{endpoint:string;item:WorkspaceItem}){
  const [note,setNote]=useState<Note|null>(null),[error,setError]=useState(""),[retry,setRetry]=useState(0);
  useEffect(()=>{
    if(!item.sourceNoteId)return;
    const controller=new AbortController();
    const params=new URLSearchParams({id:item.sourceNoteId,revision:String(item.version)});
    json<{note:Note}>(endpoint+"/notes?"+params,{signal:controller.signal}).then(result=>{
      if(!controller.signal.aborted){setError("");setNote(result.note);}
    }).catch(e=>{if(!controller.signal.aborted)setError(reason(e));});
    return ()=>controller.abort();
  },[endpoint,item.sourceNoteId,item.version,retry]);
  if(error)return <p className={styles.error} role="alert">{error} <button type="button" onClick={()=>{setError("");setRetry(n=>n+1);}}>重试预览</button></p>;
  if(!note)return <p role="status">正在读取笔记…</p>;
  const sources=note.sources?.length?note.sources:note.sourceText?[{text:note.sourceText,at:null,sessionId:note.sourceSessionId,turnId:note.sourceTurnId}]:[];
  return <section className={styles.notePreview}><p>{note.body}</p>{!!sources.length&&<details><summary>查看来源原话（{sources.length}）</summary>
    {sources.map((source,index)=>{
      const link=noteMsgLink({sourceSessionId:source.sessionId||undefined,sourceTurnId:source.turnId||undefined});
      return <blockquote key={index}>{source.text}<small>{source.at&&modified(source.at)} {link&&<a href={link} target="_blank" rel="noreferrer">打开来源会话</a>}</small></blockquote>;
    })}</details>}</section>;
}
interface NoteOperation {input:string;id:string}
function savedNoteOperation(key:string):NoteOperation|null{
  try{
    const op=JSON.parse(sessionStorage.getItem(key)||"null") as NoteOperation|null;
    if(!op||typeof op.id!=="string"||typeof op.input!=="string")return null;
    JSON.parse(op.input);return op;
  }catch{return null;}
}
function storeNoteOperation(key:string,value:NoteOperation|null){
  try{if(value)sessionStorage.setItem(key,JSON.stringify(value));else sessionStorage.removeItem(key);}catch{/* 无标签页存储时在当前面板重试。 */}
}
function NoteEditor({endpoint,request,noteId,onDone,onBack}:{endpoint:string;request:SpaceRequest;noteId?:string|null;onDone:()=>void;onBack?:()=>void}){
  const key="b1:note-submit:"+endpoint+":"+(noteId||request.turnId&&request.sessionId+":"+request.turnId||"manual");
  const [initial]=useState(()=>savedNoteOperation(key));
  const [note,setNote]=useState<Note|null>(null),[content,setContent]=useState<string>(()=>initial?JSON.parse(initial.input).text||"":""),[error,setError]=useState("");
  const [loading,setLoading]=useState(!!noteId),[busy,setBusy]=useState(false),[retry,setRetry]=useState(0);
  const operation=useRef<NoteOperation|null>(initial),saving=useRef(false);
  useEffect(()=>{
    if(!noteId)return;
    const controller=new AbortController();
    json<{note:Note}>(endpoint+"/notes?"+new URLSearchParams({id:noteId}),{signal:controller.signal}).then(({note:record})=>{
      if(!controller.signal.aborted){setNote(record);setContent(operation.current?JSON.parse(operation.current.input).text||record.body:record.body);setLoading(false);setError("");}
    }).catch(e=>{if(!controller.signal.aborted){setError(reason(e));setLoading(false);}});
    return ()=>controller.abort();
  },[endpoint,noteId,retry]);
  async function save(){
    if(saving.current)return;
    saving.current=true;setBusy(true);setError("");
    const value=note?{id:note.id,revision:note.revision,text:content.trim()}:request.mode==="note"&&request.turnId?
      {sessionId:request.sessionId,turnId:request.turnId}:{text:content.trim()};
    // 回执丢失或标签页刷新时，重放原版本及键。商家重新编辑后才开启新操作。
    const previous=operation.current?JSON.parse(operation.current.input):null;
    const retrySame=previous&&previous.id===("id" in value?value.id:undefined)&&previous.text===("text" in value?value.text:undefined);
    const input=retrySame?operation.current!.input:JSON.stringify(value);
    if(operation.current?.input!==input)operation.current={input,id:requestUuid()};
    storeNoteOperation(key,operation.current);
    try{
      const result=await json<{note:Note|null}>(endpoint+"/notes",{method:note?"PATCH":"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({...JSON.parse(input),requestId:operation.current.id})});
      if(!result.note?.id||!result.note.workspaceFileId)throw new Error("未收到已保存的笔记版本，可重试核对。");
      // 来源消息的请求键保持固定，重复点同一消息不会多建一份。
      if(request.mode!=="note")storeNoteOperation(key,null);
      onDone();
    }catch(e){setError(reason(e));}finally{saving.current=false;setBusy(false);}
  }
  const link=note&&noteMsgLink(note);
  return <section className={styles.note}>
    {onBack&&<button type="button" className={styles.back} onClick={onBack}><ArrowLeft size={15}/>返回资料</button>}
    {request.mode==="note"&&request.question?<><h3>将这条消息整理为经营笔记</h3><blockquote>{request.question}</blockquote><p>保存后可在本店其他会话中引用。</p></>:
      <><h3>{noteId?"更正经营笔记":"新建经营笔记"}</h3>
        <textarea aria-label="经营笔记内容" rows={8} value={content} onChange={e=>setContent(e.target.value)} disabled={busy||loading} maxLength={4000}
          placeholder="记录门店观察、经营口径或需要后续核实的情况…"/></>}
    {note&&<div className={styles.caption}>当前版本 v{note.revision} {link&&<a href={link} target="_blank" rel="noreferrer">查看来源消息</a>}</div>}
    {loading&&<p role="status">正在读取笔记…</p>}
    {busy&&<p role="status">正在整理经营笔记，完成后将保存到当前门店。</p>}
    {error&&<p className={styles.error} role="alert">{error} {noteId&&<button onClick={()=>{operation.current=null;storeNoteOperation(key,null);setLoading(true);setRetry(n=>n+1);}}>读取最新版本</button>}</p>}
    <button type="button" className={styles.primary} disabled={busy||loading||Boolean(noteId&&!note)||(!content.trim()&&!request.turnId)} onClick={()=>void save()}>
      {busy?"正在整理笔记…":note?"保存更正":"保存到本店"}</button>
  </section>;
}
/** 当前门店的文件浏览、选入与笔记维护，按服务端回执更新状态。 */
export function FileSpace({endpoint,request,onClose,attach,onOpenEvidence}:{
  endpoint:string;request:SpaceRequest;onClose:()=>void;attach?:Choice;onOpenEvidence?:()=>void;
}):ReactElement{
  const picking=request.mode==="pick",sources=request.mode==="sources";
  const [scope,setScope]=useState<Scope>("all"),[category,setCategory]=useState<Category|"all">("all");
  const [query,setQuery]=useState(""),[items,setItems]=useState<WorkspaceItem[]>([]),[sourceIds,setSourceIds]=useState<string[]>([]);
  const [inputIds,setInputIds]=useState<string[]>([]),[openedIds,setOpenedIds]=useState<string[]>([]),[recalledIds,setRecalledIds]=useState<string[]>([]);
  const [selected,setSelected]=useState<FileRef[]>(request.selected||[]),[detail,setDetail]=useState<WorkspaceItem|null>(null);
  const [noteEdit,setNoteEdit]=useState<string|null|undefined>(request.mode==="note"?null:undefined);
  const [busy,setBusy]=useState(""),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [loading,setLoading]=useState(true),[revision,setRevision]=useState(0);
  const [retryAction,setRetryAction]=useState<(()=>void)|null>(null);
  const [referenceNames,setReferenceNames]=useState<Record<string,string>>({});
  const [autoCapture,setAutoCapture]=useState<boolean|null>(null),[captureNotice,setCaptureNotice]=useState(""),[readNotice,setReadNotice]=useState("");
  const [captureStatus,setCaptureStatus]=useState<NoteCaptureState["captureStatus"]>("idle");
  const input=useRef<HTMLInputElement>(null),uploadIds=useRef(new WeakMap<File,string>()),failedFiles=useRef<File[]>([]);
  const loc=locationQuery(request).toString(),base=endpoint+"/workspace";
  useEffect(()=>{
    if(request.mode==="note"||(sources&&!request.turnId))return;
    const controller=new AbortController();
    const params=new URLSearchParams(loc);params.set("scope",sources?"all":scope);
    if(query.trim()&&!sources)params.set("q",query.trim());
    if(sources&&request.turnId)params.set("turnId",request.turnId);
    const delay=window.setTimeout(()=>{
      json<{items:WorkspaceItem[];sourceIds?:string[];inputIds?:string[];openedIds?:string[];recalledIds?:string[];notice?:string}>(base+"?"+params,{signal:controller.signal}).then(body=>{
        if(!controller.signal.aborted){setItems(body.items);setReadNotice(body.notice||"");setSourceIds(body.sourceIds||[]);setInputIds(body.inputIds||[]);setOpenedIds(body.openedIds||[]);setRecalledIds(body.recalledIds||[]);setLoading(false);
          if(sources){
            const ids=[...new Set([...(body.sourceIds||[]),...(body.inputIds||[]),...(body.openedIds||[]),...(body.recalledIds||[])])];
            void Promise.all(ids.map(async id=>{
              const lookup=new URLSearchParams(loc);lookup.set("id",id);
              const via=body.items.find(item=>item.sourceIds.includes(id))?.id;if(via)lookup.set("via",via);
              const meta=await json<{item:WorkspaceItem}>(base+"?"+lookup,{signal:controller.signal}).catch(()=>null);
              const item=meta?.item;
              return [id,item?item.title+(item.kind==="note"?" · v"+item.version:""):""] as const;
            })).then(entries=>{if(!controller.signal.aborted)setReferenceNames(Object.fromEntries(entries));});
          }}
      }).catch(e=>{if(!controller.signal.aborted){setError(reason(e));setLoading(false);}});
    },query?140:0);
    return ()=>{clearTimeout(delay);controller.abort();};
  },[base,loc,scope,query,revision,request.mode,sources,request.turnId]);
  useEffect(
    /** 仅查询当前会话的笔记设置和状态，缺少能力时隐藏自动整理开关。 */
    (): void | (() => void) => {
      if (!request.sessionId || category !== "note" || picking) return;
      const controller = new AbortController();
      const url = endpoint + "/notes?" + new URLSearchParams({ sessionId: request.sessionId });
      void json<NoteCaptureState>(url, { signal: controller.signal }).then(
        /** 已切换会话的迟到响应不能覆盖当前任务。 */
        (body: NoteCaptureState): void => {
          if (controller.signal.aborted) return;
          setAutoCapture(body.autoCapture ?? null);
          setCaptureNotice(body.captureNotice ?? "");
          setCaptureStatus(body.captureStatus);
        },
      ).catch(
        /** 读取失败时停止轮询，避免页面反复请求。 */
        (error: unknown): void => {
          if (controller.signal.aborted) return;
          setCaptureStatus("idle");
          setError(reason(error));
        },
      );
      /** 退出笔记页时释放请求。 */
      return (): void => controller.abort();
    }, [endpoint, request.sessionId, category, picking, revision],
  );
  useEffect(
    /** 只根据明确的运行状态轮询，文案变化不影响业务动作。 */
    (): void | (() => void) => {
      if (category !== "note" || picking || !request.sessionId || captureStatus !== "running") return;
      const timer = window.setTimeout(
        /** 刷新已授权的当前会话资料。 */
        (): void => setRevision(
          /** 触发下一轮状态读取。 */
          (value: number): number => value + 1,
        ),
        5000,
      );
      /** 任务结束、切换会话或关闭面板时撤销刷新。 */
      return (): void => window.clearTimeout(timer);
    }, [category, picking, request.sessionId, captureStatus, revision],
  );
  const refresh=()=>{setLoading(true);setRevision(n=>n+1);};
  async function toggleCapture(){
    if(!request.sessionId||autoCapture===null)return;
    setBusy("正在更新…");setError("");setRetryAction(null);
    try{
      const result=await json<{autoCapture:boolean}>(endpoint+"/notes",{method:"PUT",headers:{"Content-Type":"application/json"},body:JSON.stringify({sessionId:request.sessionId,autoCapture:!autoCapture})});
      setAutoCapture(result.autoCapture);
    }catch(e){setError(reason(e));setRetryAction(()=>toggleCapture);}finally{setBusy("");}
  }
  function toggle(item:FileRef){
    setNotice("");setError("");
    if(selected.some(x=>x.id===item.id))setSelected(selected.filter(x=>x.id!==item.id));
    else if(selected.length<8)setSelected([...selected,toFileRef(item)]);
    else setError("每次最多可添加 8 份资料。");
  }
  async function upload(files:File[]){
    if(!files.length)return;
    if(picking&&files.length+selected.length>8){setError("每次最多可添加 8 份资料。");return;}
    const scopeToSave=scope==="shop"?"shop":"session";
    const newly:FileRef[]=[],failed:File[]=[];
    setError("");setRetryAction(null);setNotice("");
    for(const [i,file] of files.entries()){
      setBusy("上传中 "+(i+1)+"/"+files.length+" · "+file.name);
      let id=uploadIds.current.get(file);if(!id){id=requestUuid();uploadIds.current.set(file,id);}
      try{newly.push(await uploadWorkspaceFile(base,request,file,id,scopeToSave));}
      catch(e){failed.push(file);setError(file.name+" · "+reason(e));}
    }
    failedFiles.current=failed;setBusy("");
    if(newly.length){
      if(picking)setSelected(old=>[...old,...newly.filter(item=>!old.some(x=>x.id===item.id))]);
      setNotice("已上传 "+newly.length+" 份资料");setCategory("all");setQuery("");refresh();
    }
  }
  async function promote(item:WorkspaceItem){
    setBusy("正在保存到门店…");setError("");setRetryAction(null);
    try{
      const {item:shared}=await json<{item:WorkspaceItem}>(base,{method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({...Object.fromEntries(locationQuery(request)),id:item.id,action:"share"})});
      setDetail(shared);setNotice("已保存到当前门店");refresh();
    }catch(e){setError(reason(e));setRetryAction(()=>()=>void promote(item));}finally{setBusy("");}
  }
  async function openSource(id:string,via?:string){
    setBusy("正在读取依据…");setError("");setRetryAction(null);
    try{const params=new URLSearchParams(loc);params.set("id",id);if(via)params.set("via",via);
      const {item}=await json<{item:WorkspaceItem}>(base+"?"+params);setDetail(item);
    }catch(e){setError(reason(e));setRetryAction(()=>()=>void openSource(id,via));}finally{setBusy("");}
  }
  const noteDone=()=>{
    if(request.mode==="note"){setNoteEdit(undefined);setNotice("已保存到本店经营笔记");return;}
    setNoteEdit(undefined);setDetail(null);setCategory("note");setScope("all");setNotice("笔记已保存");refresh();
  };
  if(noteEdit!==undefined)return <NoteEditor key={noteEdit||"new"} endpoint={endpoint} request={request} noteId={noteEdit} onDone={noteDone}
    onBack={request.mode==="note"?undefined:()=>setNoteEdit(undefined)}/>;
  const status=<>{busy&&<p role="status" className={styles.caption}>{busy}</p>}{notice&&<p role="status" className={styles.notice}><Check size={14}/>{notice}</p>}
    {readNotice&&<p className={styles.caption} role="status">{readNotice} <button type="button" onClick={refresh}>重新读取</button></p>}
    {error&&<p role="alert" className={styles.error}>{error} <button type="button" disabled={!!busy} onClick={()=>{setError("");if(retryAction)retryAction();else if(failedFiles.current.length)void upload(failedFiles.current);else refresh();}}>重试</button></p>}</>;
  if(request.mode==="note")return <div className={styles.space}>{status}<button className={styles.secondary} onClick={onClose}>返回对话</button></div>;
  if(detail){
    return <div className={styles.space}><button type="button" className={styles.back} onClick={()=>{setDetail(null);setError("");setNotice("");}}><ArrowLeft size={16}/>返回列表</button>
      <div className={styles.detail}><ItemIcon item={detail} size={26}/><h3>{detail.title}</h3><p>{labels[detail.kind]} · {size(detail.size)} · v{detail.version} · {modified(detail.updatedAt)}</p></div>
      <div className={styles.buttons}>
        <a className={styles.secondary} href={detail.downloadUrl} download><Download size={15}/>下载</a>
        {attach&&<button className={styles.secondary} onClick={()=>attach([toFileRef(detail)])}><Paperclip size={15}/>引用到对话</button>}
        {detail.scope==="session"&&<button className={styles.secondary} disabled={!!busy} onClick={()=>void promote(detail)}>保存到门店</button>}
        {detail.sourceNoteId&&<button className={styles.secondary} onClick={()=>setNoteEdit(detail.sourceNoteId)}>更正笔记</button>}
      </div>
      {detail.sourceNoteId?<NotePreview key={detail.id} endpoint={endpoint} item={detail}/>:detail.mime.startsWith("image/")?
        // eslint-disable-next-line @next/next/no-img-element
        <img className={styles.imagePreview} src={detail.url} alt={detail.title}/>:
        detail.mime==="text/html"||detail.mime==="application/pdf"||/\.(csv|xlsx|docx)$/i.test(detail.title)?<iframe className={styles.frame} title={detail.title} src={detail.url} sandbox={detail.kind==="result"&&detail.mime==="text/html"?"allow-scripts":""} referrerPolicy="no-referrer"/>:
        /^(text\/|application\/json)/.test(detail.mime)||detail.kind==="note"?<TextPreview key={detail.id} item={detail}/>:<p className={styles.caption}>下载原件可查看完整文档。</p>}
      {detail.sourceIds.length>0&&<section><h4>关联依据</h4>{detail.sourceIds.map((id,i)=><button className={styles.sourceLink} key={id} onClick={()=>void openSource(id,detail.id)}>{items.find(x=>x.id===id)?.title||"查看依据 "+(i+1)} <ChevronRight size={13}/></button>)}</section>}{status}
    </div>;
  }
  if(sources){
    const turnFiles=request.turnId?items.filter(x=>x.turnId===request.turnId):[];
    const references=[...new Set([...sourceIds,...turnFiles.filter(x=>x.kind==="result").flatMap(x=>x.sourceIds)])];
    const memory=recalledIds.filter(id=>!references.includes(id));
    const read=openedIds.filter(id=>!references.includes(id)&&!memory.includes(id));
    const inputs=inputIds.filter(id=>!references.includes(id)&&!memory.includes(id)&&!read.includes(id));
    function sourceList(title:string,ids:string[]){
      return ids.length>0&&<section><h3>{title}</h3>{ids.map((id,i)=><button key={id} className={styles.sourceLink}
        onClick={()=>void openSource(id,turnFiles.find(x=>x.sourceIds.includes(id))?.id)}>{referenceNames[id]||items.find(x=>x.id===id)?.title||"查看资料 "+(i+1)} <ChevronRight size={14}/></button>)}</section>;
    }
    return <div className={styles.space}>{status}{!!request.fieldEvidence?.length&&<FieldEvidenceList items={request.fieldEvidence}/>}
      {sourceList("引用资料",references)}
      {sourceList("本轮检索的经营笔记",memory)}
      {sourceList("工具已读取",read)}
      {sourceList("本轮提供的资料",inputs)}
      {turnFiles.length>0&&<section><h3>本轮文件</h3>{turnFiles.map(item=><FileRow key={item.id} item={item} onClick={()=>setDetail(item)}/>)}</section>}
      {loading&&request.turnId?<p role="status">正在读取本轮依据…</p>:!references.length&&!inputIds.length&&!openedIds.length&&!recalledIds.length&&!turnFiles.length&&!request.fieldEvidence?.length&&!error&&!readNotice&&<p className={styles.empty}>这条回答没有可打开的依据文件。</p>}
    </div>;
  }
  const visible=items.filter(item=>category==="all"?item.kind!=="process"||!!query:item.kind===category);
  const hiddenProcess=category==="all"&&!query?items.filter(item=>item.kind==="process"):[];
  return <div className={styles.space}>
    <div className={styles.scopes} aria-label="资料范围">{([["all","最近"],["session","本次会话"],["shop","当前门店"]] as const).map(([value,label])=>
      <button type="button" key={value} aria-pressed={scope===value} onClick={()=>{if(scope!==value){setScope(value);setLoading(true);setError("");setNotice("");}}}>{label}</button>)}</div>
    <label className={styles.search}><Search size={16}/><input type="search" aria-label="搜索资料空间" value={query} onChange={e=>setQuery(e.target.value)} placeholder="搜索资料空间"/></label>
    <div className={styles.buttons}><button type="button" disabled={!!busy} className={styles.upload} onClick={()=>input.current?.click()}><Upload size={16}/>上传文件</button>
      {!picking&&<button type="button" className={styles.secondary} onClick={()=>setNoteEdit(null)}><NotebookPen size={15}/>新建笔记</button>}
      {onOpenEvidence&&<button type="button" disabled={!!busy} className={styles.secondary} onClick={onOpenEvidence}><Database size={15}/>经营依据</button>}</div>
    <input type="file" hidden multiple ref={input} accept={acceptedFiles} aria-label="选择上传的资料文件" onChange={e=>{const files=Array.from(e.target.files||[]);e.target.value="";void upload(files);}}/>
    <div className={styles.filters} aria-label="文件用途">{(["all","upload","note","result","process"] as const).map(k=>
      <button key={k} type="button" aria-pressed={category===k} onClick={()=>{setCategory(k);setNotice("");}}>{k==="all"?"全部":labels[k]}</button>)}</div>
    {category==="note"&&request.sessionId&&!picking&&autoCapture!==null&&<label className={styles.capture}>
      <input type="checkbox" checked={autoCapture} disabled={!!busy} onChange={()=>void toggleCapture()}/>自动将本会话的经营信息整理为门店笔记</label>}
    {category==="note"&&captureNotice&&<p className={styles.caption} role="status">{captureNotice}</p>}
    {status}
    {loading?<p className={styles.empty} role="status">正在读取资料…</p>:visible.length?
      <div className={styles.list}>{visible.map(item=><FileRow key={item.id} item={item} checked={picking?selected.some(x=>x.id===item.id):undefined}
        onClick={()=>picking?toggle(item):setDetail(item)}/>)}</div>:!error&&!hiddenProcess.length&&<div className={styles.empty}><FolderOpen size={30}/><strong>{query?"没有匹配的资料":"暂无"+(category==="all"?"资料":labels[category])}</strong></div>}
    {!loading&&hiddenProcess.length>0&&<details className={styles.process}><summary>过程文件（{hiddenProcess.length}）</summary>{hiddenProcess.map(item=>
      <FileRow key={item.id} item={item} checked={picking?selected.some(x=>x.id===item.id):undefined} onClick={()=>picking?toggle(item):setDetail(item)}/>)}</details>}
    {picking&&<footer className={styles.footer}><span>已选 {selected.length}/8</span><button type="button" disabled={!!busy} className={styles.primary}
      onClick={()=>{request.onChoose?.(selected);onClose();}}><Check size={15}/>添加到消息</button></footer>}
  </div>;
}
