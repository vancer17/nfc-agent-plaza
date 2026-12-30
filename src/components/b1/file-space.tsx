/** 门店资料浏览、会话引用与经营笔记；权限和产物版本由服务端确定。 */
"use client";

import {useCallback,useEffect,useRef,useState,type ChangeEvent,type ReactElement} from "react";
import {ArrowLeft,Check,ChevronRight,Download,FileChartColumn,FileSpreadsheet,FileText,FolderOpen,ImageIcon,LayoutGrid,List,SlidersHorizontal,NotebookPen,Paperclip,Search,Upload} from "lucide-react";
import { CaptureSetting } from "./operating-note";
import type { NoteSource, OperatingNote as Note } from "@/domain/b1/operating-note";
import {workspaceAttachmentLimit,type WorkspaceItem,type WorkspaceScope} from "@/domain/b1/workspace";
import {FieldEvidenceList} from "./field-evidence";
import {acceptedFiles,uploadWorkspaceFile} from "./workspace-upload";
import {requestUuid,toFileRef,type FileRef,type SpaceRequest} from "./space-context";
import styles from "./file-space.module.css";

const labels={upload:"上传文件",note:"经营笔记",result:"分析成果",process:"过程文件"} as const;
type Category=keyof typeof labels;
type Scope="all"|"session"|"shop";
type Choice=(items:FileRef[])=>void;
/** 首次选择时分配上传编号，手动重试不换文件或保存范围。 */
interface Upload { file: File; requestId: string }
const time=new Intl.DateTimeFormat("zh-CN",{timeZone:"Asia/Shanghai",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit"});
function modified(timestamp:string){
  const date=new Date(timestamp);return Number.isNaN(date.valueOf())?"":time.format(date);
}
function size(bytes:number){return bytes<1024?bytes+" B":bytes<1024*1024?Math.ceil(bytes/1024)+" KB":(bytes/(1024*1024)).toFixed(1)+" MB";}
/** 同一会话可能存在尚未提交的草稿，目录与共享操作均使用完整定位。 */
function locationQuery(request: SpaceRequest): URLSearchParams {
  const params = new URLSearchParams();
  if (request.sessionId) params.set("sessionId", request.sessionId);
  if (request.draftId) params.set("draftId", request.draftId);
  return params;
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
  if(/\.(csv|xlsx?)$/i.test(item.title))return <FileSpreadsheet size={size}/>;
  return item.kind==="result"?<FileChartColumn size={size}/>:<FileText size={size}/>;
}
/** 选择器显示文件版本，资料管理行则进入详情。 */
function FileRow({item,onClick,checked}:{item:WorkspaceItem;onClick:()=>void;checked?:boolean}): ReactElement {
  return <button type="button" className={styles.row} onClick={onClick} aria-pressed={checked} data-picked={checked}>
    <span className={styles.icon} data-kind={item.kind}>
      {/* eslint-disable-next-line @next/next/no-img-element */}
      {item.mime.startsWith("image/")?<img src={item.url} alt="" loading="lazy"/>:<ItemIcon item={item} size={21}/>}
    </span>
    <span className={styles.rowText}><strong title={item.title}>{item.title}</strong>
      <small>{labels[item.kind]} · {item.scope==="shop"?"当前门店":"本次会话"}{checked !== undefined && " · v" + item.version}
        <span>{modified(item.updatedAt)}</span>
      </small>
    </span>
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
/** 失效的会话只保留原话，不从旧地址或文件路径猜测跳转目标。 */
function noteMsgLink(source?: NoteSource): string | undefined {
  if (!source?.sessionId || !source.turnId || typeof window === "undefined") return;
  const url = new URL(window.location.href);
  url.searchParams.set("sessionId", source.sessionId);
  url.searchParams.delete("draft");
  url.hash = "b1-turn-" + encodeURIComponent(source.turnId);
  return url.pathname + url.search + url.hash;
}

/** 在资料空间按笔记的已发布版本查阅正文和经当前权限核实的原话。 */
function NotePreview({ endpoint, item }: { endpoint: string; item: WorkspaceItem }): ReactElement {
  const [note, setNote] = useState<Note>();
  const [error, setError] = useState(""), [retry, setRetry] = useState(0);
  useEffect(
    /** 切换笔记或版本时取消原查询，避免旧来源覆盖新结果。 */
    (): void | (() => void) => {
      if (!item.sourceNoteId) return;
      const controller = new AbortController();
      const params = new URLSearchParams({ id: item.sourceNoteId, revision: String(item.version) });
      /** 读取笔记和来源，只展示实际存在的会话入口。 */
      async function read(): Promise<void> {
        try {
          const result = await json<{ note: Note }>(endpoint + "/notes?" + params, { signal: controller.signal });
          if (!controller.signal.aborted) setNote(result.note);
        } catch (error) {
          if (!controller.signal.aborted) setError(reason(error));
        }
      }
      void read();
      /** 离开资料时终止读取。 */
      return (): void => controller.abort();
    }, [endpoint, item.sourceNoteId, item.version, retry],
  );
  if (error) return <p className={styles.error} role="alert">{error} <button type="button" onClick={
    /** 对同一版本重新读取。 */
    (): void => { setError(""); setRetry(retry + 1); }
  }>重试预览</button></p>;
  if (!note) return <p role="status">正在读取笔记…</p>;
  return <section className={styles.notePreview}><p>{note.body}</p>
    {!!note.sources.length && <details><summary>查看来源原话（{note.sources.length}）</summary>
      {note.sources.map(
        /** 来源消息可见时才附会话链接，原话始终按保存版本呈现。 */
        (source: NoteSource, index: number): ReactElement => {
          const link = noteMsgLink(source);
          return <blockquote key={index}>{source.text}<small>{source.at && modified(source.at)} {link &&
            <a href={link} target="_blank" rel="noreferrer">打开来源会话</a>}</small></blockquote>;
        },
      )}
    </details>}
  </section>;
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
/** 手工维护的笔记仅跳往当前版本最新一条可核验的来源。 */
function NoteEditor({endpoint,request,noteId,onDone,onBack}:{endpoint:string;request:SpaceRequest;noteId?:string|null;onDone:()=>void;onBack?:()=>void}): ReactElement {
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
  const link = noteMsgLink(note?.sources.at(-1));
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
export function FileSpace({endpoint,request,onClose,attach,compact=false}:{
  endpoint:string;request:SpaceRequest;onClose:()=>void;attach?:Choice;compact?:boolean;
}):ReactElement{
  const picking=request.mode==="pick",sources=request.mode==="sources";
  const [filtering,setFiltering] = useState(false);
  const [gridChoice,setGridChoice] = useState<boolean>();
  const grid = gridChoice ?? compact;
  const [scope,setScope]=useState<Scope>("all"),[category,setCategory]=useState<Category|"all">("all");
  const [query,setQuery]=useState(""),[items,setItems]=useState<WorkspaceItem[]>([]);
  const [selected,setSelected]=useState<FileRef[]>(request.selected||[]),[detail,setDetail]=useState<WorkspaceItem|null>(null);
  const [noteEdit,setNoteEdit]=useState<string|null|undefined>(request.mode==="note"?null:undefined);
  const [busy,setBusy]=useState(""),[error,setError]=useState(""),[notice,setNotice]=useState("");
  const [loading,setLoading]=useState(true),[revision,setRevision]=useState(0);
  const [retryAction,setRetryAction]=useState<(()=>void)|null>(null);
  const input = useRef<HTMLInputElement>(null);
  const results = useRef<HTMLDivElement>(null);
  const activeUpload = useRef<AbortController | null>(null);
  useEffect(
    /** 离开该资料范围时停止未完成的传输和后续排队上传。 */
    (): (() => void) => {
      /** 页面已卸载时不再向新草稿交付任何引用。 */
      return (): void => activeUpload.current?.abort();
    }, [],
  );
  const loc=locationQuery(request).toString(),base=endpoint+"/workspace";
  useEffect(
    /** 文件列表只用于浏览或选入资料。现场证据已在业务轮次中，不再逐个查找文件摘要。 */
    (): void | (() => void) => {
      if (request.mode !== "browse" && request.mode !== "pick") return;
      const controller = new AbortController();
      const params = new URLSearchParams(loc);
      params.set("scope", scope);
      if (query.trim()) params.set("q", query.trim());
      /** 只接受当前目录查询结果，失败时保留手动重试。 */
      async function list(): Promise<void> {
        try {
          const { items } = await json<{ items: WorkspaceItem[] }>(base + "?" + params, { signal: controller.signal });
          if (!controller.signal.aborted) setItems(items);
        } catch (error) {
          if (!controller.signal.aborted) { setRetryAction(null); setError(reason(error)); }
        } finally {
          if (!controller.signal.aborted) setLoading(false);
        }
      }
      const delay = window.setTimeout(
        /** 输入检索条件时合并短时间内的连续请求。 */
        (): void => void list(), query ? 140 : 0,
      );
      /** 切换筛选范围或关闭面板时撤销原读取。 */
      return (): void => { clearTimeout(delay); controller.abort(); };
    }, [base, loc, scope, query, revision, request.mode],
  );
  const refresh = useCallback(
    /** 文件操作或笔记整理完成后更新列表。 */
    (): void => {
      setLoading(true);
      setRevision(
        /** 让当前目录查询失效。 */
        (value: number): number => value + 1,
      );
    }, [],
  );
  /** 切换本次选定的文件版本，保留实际选择顺序。 */
  function toggle(item:FileRef): void {
    if (activeUpload.current) return;
    setNotice("");setError("");setRetryAction(null);
    const remaining = selected.filter(
      /** 同名不同版本的文件可以分别选中。 */
      (file: FileRef): boolean => file.id !== item.id,
    );
    if (remaining.length !== selected.length) setSelected(remaining);
    else if(selected.length < workspaceAttachmentLimit)setSelected([...selected,toFileRef(item)]);
    else setError("每次最多可添加 " + workspaceAttachmentLimit + " 份资料。");
  }
  /** 选入消息只暂存到草稿。资料空间的上传按钮明确显示保留目标。 */
  async function upload(files: Upload[], scopeToSave: WorkspaceScope): Promise<void> {
    if (!files.length || activeUpload.current) return;
    setRetryAction(null);
    if (picking && files.length + selected.length > workspaceAttachmentLimit) {
      setError("每次最多可添加 " + workspaceAttachmentLimit + " 份资料。");
      return;
    }
    const controller = new AbortController();
    activeUpload.current = controller;
    const newly: FileRef[] = [], failed: Upload[] = [];
    setError("");setNotice("");
    for (const [i, item] of files.entries()) {
      const { file, requestId } = item;
      setBusy("上传中 "+(i+1)+"/"+files.length+" · "+file.name);
      try {
        newly.push(await uploadWorkspaceFile(base, request, file, requestId, scopeToSave, controller.signal, picking ? "draft" : "retain"));
      } catch (error) {
        if (controller.signal.aborted) return;
        failed.push(item);
        setError(file.name + " · " + reason(error));
      }
      if (controller.signal.aborted) return;
    }
    activeUpload.current = null;
    setBusy("");
    if (failed.length) setRetryAction(
      /** 仅本批未确认的文件可以使用本次确定的目标重试。 */
      (): (() => void) => {
        /** 复用首次请求的编号与保存意图，不按当前浏览目录改写。 */
        return (): void => void upload(failed, scopeToSave);
      },
    );
    if(newly.length){
      if (picking) setSelected(
        /** 上传重试不应重复插入同一版本。 */
        (old: FileRef[]): FileRef[] => {
          const refs = new Map<string, FileRef>();
          for (const file of [...old, ...newly]) refs.set(file.id, file);
          return [...refs.values()];
        },
      );
      setNotice((picking ? "已暂存 " : "已保存 ") + newly.length + " 份资料");
      if (picking) setScope("all");
      setCategory("all");setQuery("");refresh();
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
    {error&&<p role="alert" className={styles.error}>{error} <button type="button" disabled={!!busy} onClick={
      /** 上传及共享操作只恢复原操作，目录错误则仅刷新列表。 */
      (): void => { setError(""); if (retryAction) retryAction(); else refresh(); }
    }>重试</button></p>}</>;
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
        // Chromium 禁止在带 sandbox 属性的框架内加载 PDF 阅读器。仅静态成果交给浏览器查看，保留服务端的 CSP 和下载入口。
        detail.kind==="result"&&detail.mime==="application/pdf"?
          <iframe className={styles.frame} title={detail.title} src={detail.url} referrerPolicy="no-referrer"/>:
        detail.mime==="text/html"||detail.mime==="application/pdf"||/\.(csv|xlsx?|docx?|pptx?)$/i.test(detail.title)?<iframe className={styles.frame} title={detail.title} src={detail.url} sandbox={detail.kind==="result"&&detail.mime==="text/html"?"allow-scripts":""} referrerPolicy="no-referrer"/>:
        /^(text\/|application\/json)/.test(detail.mime)||detail.kind==="note"?<TextPreview key={detail.id} item={detail}/>:<p className={styles.caption}>下载原件可查看完整文档。</p>}
      {detail.sourceIds.length>0&&<section><h4>关联依据</h4>{detail.sourceIds.map((id,i)=><button className={styles.sourceLink} key={id} onClick={()=>void openSource(id,detail.id)}>{items.find(x=>x.id===id)?.title||"查看依据 "+(i+1)} <ChevronRight size={13}/></button>)}</section>}{status}
    </div>;
  }
  if (sources) return <div className={styles.space}>
    <FieldEvidenceList items={request.fieldEvidence ?? []}/>
  </div>;
  const visible = items.filter(
    /** 默认折叠过程文件，检索或明确选中分类后直接展示。 */
    (item: WorkspaceItem): boolean => category === "all" ? item.kind !== "process" || Boolean(query.trim()) : item.kind === category,
  );
  const hiddenProcess = category === "all" && !query.trim() ? items.filter(
    /** 折叠项与主列表使用同一份已授权的结果。 */
    (item: WorkspaceItem): boolean => item.kind === "process",
  ) : [];
  const scopes = <div className={styles.scopes} role="group" aria-label="资料范围">{([["all","最近"],["session","本次会话"],["shop","当前门店"]] as const).map(
    /** 各目录入口显示当前范围，保存中禁止改变上传目的地。 */
    ([value,label]: readonly [Scope, string]): ReactElement =>
      <button type="button" key={value} aria-pressed={scope===value} disabled={!!busy} onClick={
        /** 主动切换范围不沿用前一范围未确认的写入。 */
        (): void => {
          if (scope !== value) { setScope(value); setLoading(true); setError(""); setNotice(""); setRetryAction(null); }
        }
      }>{label}</button>,
  )}</div>;
  const search = <label className={styles.search}><Search size={17}/>
    <input type="search" aria-label="搜索资料空间" value={query} placeholder={picking && compact ? "资料空间内搜索" : "搜索资料空间"}
      onChange={
        /** 等待当前检索结果时隐藏上一关键词的可选项。 */
        (event: ChangeEvent<HTMLInputElement>): void => {
          if (results.current) results.current.scrollTop = 0;
          setQuery(event.target.value);
          setLoading(true);
          if (!retryAction) setError("");
        }
      }/>
  </label>;
  const uploads = <div className={styles.buttons}>
    <button type="button" disabled={!!busy} className={styles.upload} onClick={
      /** 显式选择本地文件，不更改当前入口的保留方式。 */
      (): void => input.current?.click()
    }><Upload size={17}/>{picking ? "上传文件" : scope === "shop" ? "上传并保存到门店" : "上传并保留在会话"}</button>
    {!picking && <button type="button" className={styles.secondary} onClick={
      /** 只有资料管理入口可以新建笔记。 */
      (): void => setNoteEdit(null)
    }><NotebookPen size={15}/>新建笔记</button>}
    <input type="file" hidden multiple ref={input} accept={acceptedFiles} aria-label="选择上传的资料文件" onChange={
      /** 只有浏览模式显式选择保存到门店时才创建共享件。 */
      (event: ChangeEvent<HTMLInputElement>): void => {
        const files = Array.from(event.target.files ?? [],
          /** 同名原件也按独立操作核对。 */
          (file: File): Upload => ({ file, requestId: requestUuid() }),
        );
        event.target.value = "";
        void upload(files, !picking && scope === "shop" ? "shop" : "session");
      }
    }/>
  </div>;
  const filters = <div className={styles.filters} role="group" aria-label="文件用途">{(["all","upload","note","result","process"] as const).map(
    /** 分类只筛选当前可访问的文件。 */
    (key: Category | "all"): ReactElement =>
      <button key={key} type="button" aria-pressed={category===key} onClick={
        /** 切换分类不清空跨分类选中的文件。 */
        (): void => { setCategory(key); setNotice(""); }
      }>{key === "all" ? "全部" : picking && key === "upload" ? "已上传" : labels[key]}</button>,
  )}</div>;
  /** 列表与网格的勾选状态都绑定已选版本。 */
  function row(item: WorkspaceItem): ReactElement {
    return <FileRow key={item.id} item={item} checked={picking ? selected.some(
      /** 同名文件可分别引用。 */
      (file: FileRef): boolean => file.id === item.id,
    ) : undefined} onClick={
      /** 选择器只修改待确认的清单，浏览模式则查看详情。 */
      (): void => picking ? toggle(item) : setDetail(item)
    }/>;
  }
  const listing = <>
    {status}
    {loading ? <p className={styles.empty} role="status">正在读取资料…</p> : visible.length ?
      <div className={styles.list}>{visible.map(row)}</div> : !error && !hiddenProcess.length &&
      <div className={styles.empty}><FolderOpen size={30}/><strong>{query ? "没有匹配的资料" : "暂无"+(category==="all"?"资料":labels[category])}</strong></div>}
    {!loading && hiddenProcess.length > 0 && <details className={styles.process}>
      <summary>过程文件（{hiddenProcess.length}）</summary><div className={styles.list}>{hiddenProcess.map(row)}</div>
    </details>}
  </>;
  if (!picking) return <div className={styles.space}>
    {scopes}{search}{uploads}{filters}
    {category === "note" && request.sessionId && <CaptureSetting endpoint={endpoint} sessionId={request.sessionId} onSettled={refresh}/>}
    {listing}
  </div>;
  const source = scope === "all" ? "最近" : scope === "session" ? "本次会话" : "当前门店";
  return <div className={styles.picker} data-compact={compact} data-grid={grid}>
    <div className={styles.toolbar}>
      {search}
      <button type="button" aria-label={grid ? "列表视图" : "网格视图"} onClick={
        /** 保留筛选条件和跨页选择，只改变文件排列。 */
        (): void => setGridChoice(!grid)
      }>{grid ? <List size={19}/> : <LayoutGrid size={19}/>}</button>
      <button type="button" aria-label="筛选资料空间来源" aria-expanded={filtering}
        data-active={scope !== "all" || category !== "all"} onClick={
          /** 用户主动展开会话、门店和用途筛选。 */
          (): void => {
            if (results.current) results.current.scrollTop = 0;
            setFiltering(!filtering);
          }
        }><SlidersHorizontal size={19}/></button>
    </div>
    <div className={styles.results} ref={results}>
      {filtering && <div className={styles.options}>{scopes}{filters}</div>}
      <div className={styles.pickerHead}>
        <h3>{query ? "搜索结果" : source}{category !== "all" && " · " + labels[category]}</h3>
        {uploads}
      </div>
      {listing}
    </div>
    {(selected.length > 0 || Boolean(request.selected?.length)) && <footer className={styles.footer}>
      <span>已选 {selected.length}/{workspaceAttachmentLimit}</span>
      <button type="button" disabled={!!busy} className={styles.primary} onClick={
        /** 关闭或取消时不改草稿，只有确认后才提交最新选择。 */
        (): void => { request.onChoose?.(selected); onClose(); }
      }><Check size={15}/>{selected.length ? "添加到消息" : "移除已选附件"}</button>
    </footer>}
  </div>;
}
