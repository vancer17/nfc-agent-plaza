/**
 * 新建和继续修改共用输入区。文字、文件、相册、拍照、粘贴和拖放均需要用户主动发送。
 * 缩略图仅在当前组件持有的本地 File 上生成。历史不下载原件。
 */
import Image from "next/image";
import { ArrowRight, ArrowUp, Camera, FileText, FolderOpen, ImageIcon, LoaderCircle, Paperclip, Plus, Sheet, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactElement } from "react";
import { factoryPromptLimit, factoryUploadLimit } from "@/domain/app-factory/model";
import type { ProjectRequest } from "@/domain/app-factory/sql-client";
import { sqlFileLimit, type SqlApp } from "@/domain/app-factory/sql-model";
import { createAnonymousId } from "@/lib/anonymous-id";
import { submitPrompt } from "./input";
import { ideas } from "./project-art";
import { Modal } from "./modal";
import s from "./workspace.module.css";

const pictures = "image/jpeg,image/png,image/webp";
const accept = pictures + ",.xlsx,.txt,.md,.csv,.docx,.pdf";
const limit = factoryUploadLimit/1024/1024;

/** 清单中的最少信息，刷新后也支持查看文件名和大小。 */
type FileInfo = SqlApp["history"][number]["files"][number];
/** 发送材料的消费方区分新项目与当前应用修改。 */
type ComposerProps = { submit: (request: ProjectRequest) => Promise<void>; editing?: boolean; disabled?: boolean; suggestion?: string; previous?: string };

/** 根据真实文件大小显示短单位。 */
function fileSize(size: number): string {
  if (size<1024) return size+" B";
  return size<1048576 ? Math.round(size/1024)+" KB" : (size/1048576).toFixed(1)+" MB";
}

/** 打开已明确选择的附件。非图片文件不在当前来源执行或渲染。 */
function FileTile({ info, file, remove }: { info: FileInfo; file?: File; remove?: () => void }): ReactElement {
  const [image,setImage] = useState<{src:string; file:File}>();
  const src = image && image.file===file ? image.src : "";
  const [open,setOpen] = useState(false);
  const extension = info.name.split(".").at(-1)?.toUpperCase();
  const sheet = extension==="XLSX" || extension==="CSV";
  const icon = <span className={s.filemark} data-format={sheet ? "sheet" : extension}>
    {sheet ? <Sheet size={21}/> : <FileText size={21}/>}</span>;

  useEffect(/** 只创建本地位图的临时地址。 */ () => {
    if (!file || !/\.(?:jpe?g|png|webp)$/i.test(file.name)) return;
    const uri = URL.createObjectURL(file);
    const preview = new window.Image();
    preview.onload = /** 仅在浏览器确认图片能解码时展示缩略图。 */ (): void => setImage({src:uri,file});
    preview.src=uri;
    return /** 提交、移除或切换门店后释放浏览器资源。 */ (): void => {
      preview.onload=null; URL.revokeObjectURL(uri);
    };
  }, [file]);

  /** 图片无法解码时降级为带名称的卡片。 */
  function invalid(): void { setImage(undefined); }
  /** 关闭文件详情。 */
  function close(): void { setOpen(false); }

  return <div className={s.attachment} data-picture={!!src}>
    <button type="button" className={s.filetile} aria-label={"查看 "+info.name} title={info.name}
      onClick={/** 本机预览不请求外部服务。 */ (): void => setOpen(true)}>
      {src ? <Image width={64} height={64} unoptimized src={src} alt={info.name} onError={invalid}/>
        : <>{icon}<span className={s.filelabels}><span className={s.ellipsis}>{info.name}</span>
          <small className={s.ellipsis}>{extension} · {fileSize(info.size)}</small></span></>}
    </button>
    {remove && <button type="button" className={s.unpin} aria-label={"移除 "+info.name} onClick={remove}><X size={13}/></button>}
    {open && <Modal title={info.name} close={close}>
      <div className={s.filelarge}>{src ? <Image unoptimized width={720} height={520} src={src} alt={info.name} onError={invalid}/> : icon}</div>
      <div className={s.muted}>{extension} · {fileSize(info.size)} · {src ? "本机预览" : file ? "仅展示文件信息" : "历史仅保留附件信息"}</div>
    </Modal>}
  </div>;
}

/** 同一会话中允许查看刚发出的本地附件，刷新页面仅展示服务端元信息。 */
export function SentFiles({ items, local }: { items: FileInfo[]; local?: File[] }): ReactElement | null {
  if (!items.length) return null;
  return <div className={s.files + " " + s.sentFiles}>{items.map(/** 名称和大小匹配才复用本机原图。 */ (info,i) =>
    <FileTile key={i+info.name} info={info} file={local?.[i]?.name===info.name && local[i].size===info.size ? local[i] : undefined}/>)}</div>;
}

/** 本地示例和用户文件共用同一条附件管线，未发送前不触发任务。 */
async function example(path: string, name: string): Promise<File> {
  const result = await fetch("/app-factory/"+path, { signal:AbortSignal.timeout(10000) });
  if (!result.ok) throw new Error("无法加载示例附件。");
  const blob = await result.blob();
  return new File([blob],name,{type:blob.type});
}

/** 新建时附带灵感短句，续改时保留较紧凑的发送按钮。 */
export function Composer({ submit, editing, disabled, suggestion, previous }: ComposerProps): ReactElement {
  const [prompt,setPrompt] = useState(previous ?? "");
  const [files,setFiles] = useState<File[]>([]);
  const [error,setError] = useState("");
  const [loading,setLoading] = useState(false);
  const [picker,setPicker] = useState<{left:number; top:number}>();
  const [dropping,setDropping] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const text = useRef<HTMLTextAreaElement>(null);
  const requestId = useRef("");
  const locked = disabled || loading;

  /** 请求内容变化后生成新的幂等号，网络错误时仍可按原号重发。 */
  function type(value: string): void { setPrompt(value); setError(""); requestId.current=""; }
  /** 每个来源都遵守相同的数量、格式和总大小限制。 */
  function attach(incoming: File[]): boolean {
    const next = [...files,...incoming];
    if (next.length>sqlFileLimit) { setError("一次最多添加 "+sqlFileLimit+" 个附件。"); return false; }
    let size=0;
    for (const file of next) {
      if (!/\.(?:jpe?g|png|webp|xlsx|txt|md|csv|docx|pdf)$/i.test(file.name)) {
        setError("支持 JPG、PNG、WebP、PDF（文字版）、DOCX、XLSX、TXT、MD 与 CSV。"); return false;
      }
      if (!file.size) { setError("请移除空文件后重试。"); return false; }
      size+=file.size;
    }
    if (size>factoryUploadLimit) { setError("附件总大小不能超过 "+limit+" MiB。"); return false; }
    setFiles(next); setError(""); requestId.current="";
    return true;
  }
  /** 单独移除一个文件，不清除其他附件与输入。 */
  function remove(index: number): void {
    setFiles(files.filter(/** 同名文件按位置区分。 */ (_,i) => i!==index));
    requestId.current=""; setError("");
  }
  /** 允许连续选择相同文件。 */
  function select(event: ChangeEvent<HTMLInputElement>): void {
    const selected = Array.from(event.currentTarget.files ?? []);
    event.currentTarget.value="";
    if (selected.length && !locked) attach(selected);
  }
  /** 手机使用原生拍摄或照片选择；桌面可以从普通文件选择器添加多种格式。 */
  function pick(source:"camera"|"photos"|"files"): void {
    setPicker(undefined);
    const element = input.current;
    if (!element || locked) return;
    element.accept = source==="files" ? accept : pictures;
    element.multiple = source!=="camera";
    if (source==="camera") element.setAttribute("capture","environment");
    else element.removeAttribute("capture");
    element.click();
  }
  /** 附件按钮将桌面菜单限制在当前视口，窄屏时改用底部面板。 */
  function add(trigger: HTMLButtonElement): void {
    const rect = trigger.getBoundingClientRect();
    setPicker({left:Math.max(8,Math.min(rect.left-4,window.innerWidth-246)),
      top:rect.bottom+202<window.innerHeight ? rect.bottom+8 : Math.max(8,rect.top-202)});
  }
  /** 加入示例，不替换用户已有文字或附件。 */
  async function sample(): Promise<void> {
    setPicker(undefined);
    setLoading(true);
    try {
      const demo = await Promise.all([example("piano.png","琴房开放海报.png"),example("piano-rules.pdf","预约规则.pdf")]);
      if (attach(demo) && !prompt.trim()) type("参考附件，帮我做一个按小时预约琴房的应用。");
    } catch { setError("无法读取示例附件，请稍后重试。"); }
    finally { setLoading(false); }
  }
  /** 仅收到受理回执后清空编辑器，未确认时保留重试材料。 */
  async function send(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (locked) return;
    if (!prompt.trim() && !files.length) { text.current?.focus();setError("请写下需求，或添加照片和文件。");return; }
    setError(""); setLoading(true);
    try {
      requestId.current ||= createAnonymousId();
      await submit({ prompt:prompt.trim(), files, requestId:requestId.current });
      type(""); setFiles([]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "暂时无法确认结果，请重试。");
    } finally { setLoading(false); }
  }

  return <>
    {editing && suggestion && !prompt && !files.length && <div className={s.suggestion}><span className={s.tiny}>试试继续修改</span>
      <button type="button" className={s.out} disabled={locked}
        onClick={/** 建议只填入输入框，用户仍可改写后再发送。 */ (): void => {type(suggestion);text.current?.focus();}}>
        {suggestion}<Plus size={14}/></button>
    </div>}
    <form className={s.compose+" "+s.composer} onSubmit={send} data-dropping={dropping}
      onPaste={/** 只截获剪贴板文件，普通文字保留默认行为。 */ (event): void => {
        if (!event.clipboardData.files.length || locked) return;
        event.preventDefault(); attach(Array.from(event.clipboardData.files));
      }}
      onDragOver={/** 拖入文件时提供落点反馈。 */ (event): void => {
        if (event.dataTransfer.types.includes("Files")) { event.preventDefault(); setDropping(!locked); }
      }}
      onDragLeave={/** 指针离开时恢复原样。 */ (): void => setDropping(false)}
      onDrop={/** 不允许浏览器替换当前页面打开文件。 */ (event): void => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault(); setDropping(false);
        if (!locked) attach(Array.from(event.dataTransfer.files));
      }}>
      {!!files.length && <div className={s.files}>{files.map(/** 禁止请求处理中更换材料。 */ (file,index) =>
        <FileTile key={index+file.name+file.lastModified} info={file} file={file}
          remove={locked ? undefined : /** 删除指定文件。 */ (): void => remove(index)}/>)}</div>}
      <textarea ref={text} rows={2} maxLength={factoryPromptLimit} aria-label={editing?"修改应用的要求":"描述门店应用需求"}
        placeholder={editing?"还想怎么改？比如，增加备注栏…":"例如，做一个琴房预约应用，按小时登记，同一时段不能重复预订…"}
        value={prompt} disabled={locked} onKeyDown={submitPrompt}
        onChange={/** 文本变化后保留当前附件。 */ (event): void => type(event.currentTarget.value)}/>
      {error && <p role="alert" className={s.inputError}>{error}</p>}
      <div className={s.spread}>
        <input type="file" ref={input} hidden multiple accept={accept} onChange={select} aria-label="选取本机附件"/>
        <button type="button" disabled={locked} className={s.plus} aria-expanded={!!picker} aria-haspopup="dialog" aria-label="添加照片和文件"
          title="添加照片和文件" onClick={/** 定位到本次点击的输入区。 */ (event): void => add(event.currentTarget)}><Plus size={21}/></button>
        {editing && <span className={s.tiny}>仅修改草稿</span>}
        <button type="submit" className={s.primary+" "+s.submit} disabled={locked}
          aria-label={editing?"发送修改要求":"开始生成"}>
          {!editing && (loading ? "正在提交" : "开始生成")}
          {loading ? <LoaderCircle size={16} className={s.spin}/> : editing ? <ArrowUp size={17}/> : <ArrowRight size={16}/>}
        </button>
      </div>
    </form>
    {picker && <Modal title="添加附件" anchor={picker} close={/** 取消选择时原输入保持不变。 */ (): void => setPicker(undefined)}>
      <div className={s.sources}>
        <button onClick={/** 进入拍照界面。 */ (): void => pick("camera")}><Camera/>拍照</button>
        <button className={s.mobile} onClick={/** 仅选择照片。 */ (): void => pick("photos")}><ImageIcon/>照片</button>
        <button className={s.mobile} onClick={/** 添加非图片文件。 */ (): void => pick("files")}><FolderOpen/>文件</button>
        <button className={s.desktop} onClick={/** 电脑统一从文件选择器添加。 */ (): void => pick("files")}><Paperclip/>添加照片和文件</button>
      </div>
      {!editing && <button type="button" className={s.example} onClick={sample}><Sparkles size={17}/>试用示例附件</button>}
      <small>最多 {sqlFileLimit} 个附件，合计 {limit} MiB。请勿上传敏感信息。</small>
    </Modal>}
    {!editing && <div className={s.ideas}><span className={s.tiny}>试试这些</span>{ideas.map(
      /** 例子只是可编辑的需求，不触发任务。 */
      ({label,prompt:idea,icon:Icon,color}) => <button type="button" key={label} className={s.out} disabled={locked}
        onClick={/** 直接修改仍可保留参考文件。 */ (): void => {type(idea);text.current?.focus();}}>
        <Icon size={15} color={color}/>{label}</button>)}</div>}
  </>;
}
