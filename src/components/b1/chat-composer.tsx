/** 门店经营提问、业务追问与当前草稿的多文件引用。 */
"use client";

import {useCallback,useContext,useEffect,useRef,useState,useSyncExternalStore,type ChangeEvent,type ClipboardEvent,type FormEvent,type ReactElement} from "react";
import {ArrowUp,Camera,ListPlus,MapPin,NotebookPen,Plus,Upload,X} from "lucide-react";
import {
  chatMessageLimit, responseTextLimit, type Clarification, type ClarificationResponse, type EvidenceScope,
} from "@/domain/b1/chat";
import type {ShopMapPin} from "@/domain/shops";
import type { B1Period } from "@/domain/b1/evidence";
import type { Supplement } from "@/domain/b1/supplement";
import { CaptureEditor, SupplementEditor } from "./composer-extras";
import writeStyles from "./write-card.module.css";
import {pinToWgs84} from "@/domain/shop-map";
import {attachmentOnlyPrompt,workspaceAttachmentLimit} from "@/domain/b1/workspace";
import {MapPinPicker} from "@/components/shops/store-pin-picker";
import {clipboardFiles,useComposerUploads} from "./composer-uploads";
import {DraftAttachments,type DraftFile} from "./draft-attachments";
import {acceptedFiles} from "./workspace-upload";
import {DesktopCamera,photoAccept} from "./photo-capture";
import {SpaceContext,toFileRef,type FileRef,type SpaceLocation} from "./space-context";
import styles from "./chat.module.css";
import field from "./field.module.css";
import tools from "./materials-menu.module.css";
import spaceStyle from "./file-space.module.css";

/** 输入区交给运行客户端的用户选择，文件预览信息仅在当前页面使用。 */
export interface UserInput {
  message: string;
  evidenceScope: EvidenceScope;
  supplement?: Supplement;
  captureText?: string;
  responses?: ClarificationResponse[];
  clarificationId?: string;
  skip?: boolean;
  location?: { label: string; latitude: number; longitude: number };
  workspaceFileIds?: string[];
  workspaceFiles?: FileRef[];
  attachmentsOnly?: boolean;
}
/** 对每题按稳定编号保存草稿，选项重排不影响对应关系。 */
interface StoredDraft {
  text: string;
  responses: ClarificationResponse[];
  pin?: ShopMapPin;
  references: DraftFile[];
  includeStore?: boolean;
}
const empty: StoredDraft = { text: "", responses: [], references: [] };
function restore(key:string):StoredDraft{
  try{return {...empty,...JSON.parse(sessionStorage.getItem(key)||"{}")};}catch{return empty;}
}
export function clearComposer(key:string){
  try{sessionStorage.removeItem(key);sessionStorage.removeItem(key+":file");}catch{/* 禁用存储仍能发送。 */}
}
/** 首次提问受理后草稿和附件随会话迁移，等到有正式答复才清理。 */
export function bindComposer(from:string,to:string){
  if(from===to)return;
  try{
    for(const suffix of ["",":file"]){
      const value=sessionStorage.getItem(from+suffix);
      if(value!==null)sessionStorage.setItem(to+suffix,value);
    }
    clearComposer(from);
  }catch{/* 存储不可用时仍保留本轮提问。 */}
}
/** 由会话传入待答事项及其允许的最大资料范围。 */
interface ComposerProps {
  storageKey:string;question?:Clarification;hasThread:boolean;formId?:string;
  period?: B1Period; asOf?: string; sessionId?: string;
  rejected?: Pick<UserInput, "supplement" | "captureText">;
  address?:string;shopId?:string;shopName:string;mapPin?:ShopMapPin;inheritedScope?:EvidenceScope;
  getLocation:()=>SpaceLocation;onSend:(input:UserInput)=>Promise<boolean>;
}
const subscribeHydration=()=>()=>{};
/** 未开通时只呈现输入区，不初始化上传、附件监听或草稿提交。 */
export function InactiveComposer({allShops=false}:{allShops?:boolean}): ReactElement {
  return <div className={styles.composer+" "+styles.inactive}>
    <textarea disabled rows={2} aria-label="想分析的经营问题" placeholder={allShops ? "跨店诊断暂不可用，仍可查看历史与经营依据。" : "智能诊断暂不可用，仍可查看历史、资料和报告。"}/>
    <div className={styles.controls}>
      {!allShops&&<button type="button" disabled className={spaceStyle.add}><Plus size={16} aria-hidden/>添加文件</button>}
      <button type="button" disabled className={styles.send} aria-label="发送经营问题"><ArrowUp size={18} aria-hidden/></button>
    </div>
  </div>;
}
/** 浏览器水合后才读取该经营者在本标签页的草稿。 */
export function ReplyComposer(props:ComposerProps):ReactElement|null{
  // 草稿含当前标签页私有数据，首次服务端渲染与客户端水合共用空状态。
  const ready=useSyncExternalStore(subscribeHydration,()=>true,()=>false);
  return ready?<DraftComposer {...props}/>:null;
}
/** 结合当前追问与已选择的文件组装提交，位置必须由经营者主动标注。 */
function DraftComposer({
  storageKey, question, hasThread, formId, onSend, address = "", shopId, shopName, mapPin,
  inheritedScope = "store", getLocation, period, asOf, sessionId, rejected,
}: ComposerProps): ReactElement {
  const [draft,setDraft]=useState(
    /** 跨店草稿移除所有单店专属信息。 */
    (): StoredDraft => {
    const saved=restore(storageKey);
    // 跨店只允许提问和回答追问，不能从旧草稿引入单店文件或位置。
    return shopId?saved:{...saved,pin:undefined,references:[]};
  });
  const [error,setError]=useState(""),[picker,setPicker]=useState(false),[camera,setCamera]=useState(false);
  // 写入权限只存在于本次编辑，不从本地存储或其他会话恢复。
  const [editor, setEditor] = useState<"supplement" | "capture">();
  const [supplement, setSupplement] = useState<Supplement | undefined>(rejected?.supplement);
  const [captureText, setCaptureText] = useState(rejected?.captureText ?? "");
  /** 取消单店专属操作，切回含门店的范围时需要重新指定。 */
  const clearExtras = useCallback(
    /** 关闭可能仍在编辑的授权框并释放尚未发送的内容。 */
    (): void => { setEditor(undefined); setSupplement(undefined); setCaptureText(""); }, [],
  );
  /** 取消编辑不影响此前已附到本轮的内容。 */
  function closeEditor(): void { setEditor(undefined); }
  const capture=useRef<HTMLInputElement>(null),album=useRef<HTMLInputElement>(null),localFiles=useRef<HTMLInputElement>(null);
  const sending=useRef(false);
  const space=useContext(SpaceContext);
  const current=useRef(draft);
  const update=useCallback((next:Partial<StoredDraft>)=>{
    const merged={...current.current,...next};current.current=merged;setDraft(merged);
    try{sessionStorage.setItem(storageKey,JSON.stringify(merged));}catch{/* 保留内存草稿。 */}
  },[storageKey]);
  const onUploaded=useCallback(
    /** 新增引用时恢复仅用文件，需再次明确授权才能使用门店资料。 */
    (file:FileRef,order:number):void=>{
    const existing=current.current.references;
    if(!existing.some(
      /** 按文件编号去重，防止上传重试插入第二份引用。 */
      (item:DraftFile):boolean=>item.id===file.id,
    )){
      const refs=[...existing,{...file,order}];
      clearExtras();
      update({includeStore:false,references:refs.sort(
        /** 根据选入顺序还原异步上传的文件。 */
        (a:DraftFile,b:DraftFile):number=>(a.order??0)-(b.order??0),
      )});
    }
  },[update, clearExtras]);
  const uploads=useComposerUploads(storageKey,shopId?"/api/merchant/shops/"+encodeURIComponent(shopId)+"/diagnosis/workspace":null,onUploaded);
  const pending=uploads.jobs;
  const setReferences=useCallback(
    /** 合并资料空间的选择，仅新增文件才收窄当前资料范围。 */
    (items:FileRef[]):void=>{
    const unique=[...new Map(items.map(item=>[item.id,item])).values()];
    if(unique.length+pending.current.length>workspaceAttachmentLimit){setError("每次最多可添加 8 份资料。");return;}
    const previous=new Map(current.current.references.map(file=>[file.id,file.order??0]));
    let order=Math.max(Date.now(),...previous.values(),...pending.current.map(job=>job.order??0));
    const references: DraftFile[] = [];
    let includeStore = current.current.includeStore;
    for (const file of unique) {
      if (!previous.has(file.id)) { includeStore = false; clearExtras(); }
      references.push({ ...file, order: previous.get(file.id) ?? ++order });
    }
    setError("");
    update({ references, includeStore });
  },[pending,update,clearExtras]);
  useEffect(()=>space?.register(items=>setReferences([...current.current.references,...items])),[space,setReferences]);
  function addFiles(files:File[]){
    const refs=current.current.references;
    if(files.length)setError(uploads.enqueue(files,getLocation(),refs.length,Math.max(0,...refs.map(file=>file.order??0))));
  }
  /** 只保留页面当前可见问题与选项的编号，未作答的题保留空值。 */
  const responses = question?.questionIds.map(
    /** 按业务编号恢复一题，不以问题或选项文案推断选择。 */
    (questionId: string, index: number): ClarificationResponse => {
      const saved = draft.responses.find(
        /** 查找当前题的本地草稿。 */
        (item: ClarificationResponse): boolean => item.questionId === questionId,
      );
      const choiceIds = question.choiceIds[index].filter(
        /** 排除已不在该题选项中的编号。 */
        (id: string): boolean => Boolean(saved?.choiceIds.includes(id)),
      );
      return { questionId, choiceIds, text: saved?.text ?? "" };
    },
  );
  /** 将回答存回同一题，保留其它题的已有选择。 */
  function edit(index: number, change: Partial<Pick<ClarificationResponse, "choiceIds" | "text">>): void {
    if (!responses) return;
    update({ responses: responses.with(index, { ...responses[index], ...change }) });
  }
  /** 粘贴图文时按光标位置合并文本，上传只添加到本轮草稿。 */
  function paste(event:ClipboardEvent<HTMLTextAreaElement>,questionIndex?:number):void{
    const files=clipboardFiles(event.clipboardData);
    if(!files.length)return;
    event.preventDefault();
    const input=event.currentTarget, text=event.clipboardData.getData("text/plain");
    if(text){
      const start=input.selectionStart,end=input.selectionEnd;
      const insertion=text.slice(0,Math.max(0,input.maxLength-input.value.length+end-start));
      const next=input.value.slice(0,start)+insertion+input.value.slice(end);
      if(questionIndex===undefined)update({text:next});
      else edit(questionIndex, { text: next });
      requestAnimationFrame(()=>{if(input.isConnected)input.setSelectionRange(start+insertion.length,start+insertion.length);});
    }
    addFiles(files);
  }
  function openCamera(){
    if(/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)||(navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1))capture.current?.click();else setCamera(true);
  }
  const withFiles = draft.references.length > 0;
  const filesOnly = inheritedScope === "selectedFiles" || (withFiles && draft.includeStore !== true);
  const evidenceScope = filesOnly ? "selectedFiles" : "store";
  const pin = filesOnly ? undefined : draft.pin;
  const maySupplement = shopId && !filesOnly && period && asOf;
  const mayCapture = shopId && sessionId && !filesOnly && (!supplement || supplement.saveToShop);
  const answered = responses?.some(
    /** 允许部分作答，至少一题有文字或选项即可继续。 */
    (item: ClarificationResponse): boolean => Boolean(item.text.trim() || item.choiceIds.length),
  );
  const canSubmit = !uploads.pending.length && Boolean(withFiles || pin || (maySupplement && supplement) ||
    (question ? answered : draft.text.trim() || (mayCapture && captureText)));

  /** 单选再次点击可清空，多选按选项编号独立切换。 */
  function select(index: number, id: string): void {
    if (!responses || !question) return;
    const previous = responses[index].choiceIds;
    const choiceIds = previous.includes(id) ? previous.filter(
      /** 取消选中时仅移除当前项。 */
      (old: string): boolean => old !== id,
    ) : question.multiSelect[index] ? [...previous, id] : [id];
    edit(index, { choiceIds });
  }
  /** 避免重复点击提交，同一份草稿只在收到成功结果后清空。 */
  async function send(input:UserInput):Promise<void>{
    if(sending.current||pending.current.length)return;
    sending.current=true;
    try{if(await onSend(input)){clearComposer(storageKey);current.current=empty;setDraft(empty);clearExtras();}}
    finally{sending.current=false;}
  }
  /** 展示消息由选项标签和补充文字合成，实际回答始终通过稳定编号传递。 */
  function submit(event: FormEvent): void {
    event.preventDefault();
    const submitter = event.nativeEvent instanceof SubmitEvent ? event.nativeEvent.submitter : null;
    const prompt = submitter instanceof HTMLButtonElement && submitter.name === "prompt" ? submitter.value : "";
    if (prompt && uploads.pending.length) {
      setError("请等待文件上传完成后再提问。");
      return;
    }
    if (!canSubmit && !prompt) return;
    if (prompt && !draft.text) update({ text: prompt });
    const lines: string[] = [];
    const replies: ClarificationResponse[] = [];
    if (question && responses) {
      for (const [index, item] of responses.entries()) {
        const text = item.text.trim();
        replies.push({ ...item, text });
        const labels = item.choiceIds.map(
          /** 将当前题的选项编号转换为仅供气泡展示的标签。 */
          (id: string): string => question.choices[index][question.choiceIds[index].indexOf(id)],
        );
        const line = [labels.join("、"), text].filter(Boolean).join(" · ");
        if (line) lines.push(line);
      }
    } else if (prompt || draft.text.trim()) lines.push(prompt || draft.text.trim());
    if (mayCapture && captureText) {
      if (question && !replies.some(
        /** 仅允许使用店主手输的连续片段，不自动从选项文字生成授权。 */
        (reply: ClarificationResponse): boolean => reply.text.includes(captureText),
      )) {
        setError("授权整理的原话须来自本轮手输答复，请核对或移除。");
        return;
      }
      if (!question && !lines[0]?.includes(captureText)) lines.push(captureText);
    }
    if (maySupplement && supplement && !lines.length) lines.push("请结合本轮补录数据分析。");
    const point = pin ? pinToWgs84(pin) : undefined;
    if (pin) lines.push("本次会话的门店入口：" + pin.label);
    const attachmentsOnly = withFiles && !lines.length;
    const message = attachmentsOnly ? attachmentOnlyPrompt : lines.join("\n");
    if (message.length > chatMessageLimit) {
      setError("选项与补充文字合计不能超过 " + chatMessageLimit + " 字，请精简后再提交。");
      return;
    }
    void send({
      message,
      evidenceScope,
      ...(maySupplement && supplement ? { supplement } : {}),
      ...(mayCapture && captureText ? { captureText } : {}),
      ...(question ? { clarificationId: question.id, responses: replies, skip: false } : {}),
      ...(withFiles ? {
        attachmentsOnly,
        workspaceFiles: draft.references.map(toFileRef),
        workspaceFileIds: draft.references.map(
          /** 提交时只携带服务端已签发的引用编号。 */
          (file: DraftFile): string => file.id,
        ),
      } : {}),
      location: pin && point ? { label: pin.label, latitude: point.lat, longitude: point.lng } : undefined,
    });
  }
  return <><form id={formId} className={styles.composer} onSubmit={submit}><div className={styles.composerFields}>
    {shopId&&<DraftAttachments files={draft.references} jobs={uploads.pending} shopId={shopId} getLocation={getLocation}
      onRemove={id=>update({references:current.current.references.filter(file=>file.id!==id)})} onCancel={uploads.remove} onRetry={uploads.retry}/>}
    {shopId && withFiles && inheritedScope === "store" ? (
      <fieldset className={styles.scopePicker}>
        <legend className={styles.srOnly}>本轮资料范围</legend>
        <label><input type="radio" name="evidenceScope" checked={filesOnly} onChange={
          /** 收窄本轮范围，位置标注不会随附件提交。 */
          (): void => { clearExtras(); update({ includeStore: false }); }
        }/>仅用选中文件</label>
        <label><input type="radio" name="evidenceScope" checked={!filesOnly} onChange={
          /** 仅在用户明确选择后允许混合当前门店资料。 */
          (): void => update({ includeStore: true })
        }/>同时使用门店资料</label>
      </fieldset>
    ) : question && <p className={styles.scopeHint}>
      {filesOnly ? "沿用原问题范围，仅用选中文件" : shopId ? "沿用原问题范围，使用本店资料" : "沿用原问题范围，使用所有门店的经营资料"}
    </p>}
    {maySupplement && supplement && <div className={writeStyles.chip}>
      <button type="button" onClick={
        /** 发送前可核对精确期间和指标。 */
        (): void => setEditor("supplement")
      }>{supplement.scope} · {supplement.metrics.length} 项补录 · {supplement.saveToShop ? "发送时保存到本店" : "仅本轮使用"}</button>
      <button type="button" aria-label="移除补录" onClick={
        /** 清除本轮补录和它附带的写入选择。 */
        (): void => setSupplement(undefined)
      }><X size={15}/></button>
    </div>}
    {mayCapture && captureText && <div className={writeStyles.chip}>
      <button type="button" onClick={
        /** 重新核对本轮获准整理的原话。 */
        (): void => setEditor("capture")
      }>授权长期保存 · {captureText}</button>
      <button type="button" aria-label="移除本轮整理授权" onClick={
        /** 清空待整理内容，不修改本会话开关。 */
        (): void => setCaptureText("")
      }><X size={15}/></button>
    </div>}
    {question && responses ? <div className={styles.clarify}><h3>你的答复</h3>
      {question.questions.map(
        /** 使用问题编号保持表单控件和已填写答案的对应关系。 */
        (item: string, i: number): ReactElement =>
        <fieldset key={question.questionIds[i]} className={styles.answerGroup} aria-label={item}>
          <legend>{question.questions.length > 1 ? (i + 1) + ". " : ""}{item}</legend>
          {question.choices[i].length > 0 && <div className={styles.prompts}>{question.choices[i].map(
            /** 展示完整候选项，包括恰好名为“跳过”的普通选项。 */
            (choice: string, j: number): ReactElement => {
              const id = question.choiceIds[i][j];
              const checked = responses[i].choiceIds.includes(id);
              /** 将此选项变更保存到对应题目。 */
              const toggle = (): void => select(i, id);
              return question.multiSelect[i] ?
                <label key={id} className={styles.checkChoice}>
                  <input type="checkbox" aria-label={choice} checked={checked} onChange={toggle}/>{choice}
                </label> :
                <button key={id} type="button" aria-pressed={checked} onClick={toggle}>{choice}</button>;
            },
          )}</div>}
          <textarea aria-label={item} value={responses[i].text} rows={2} maxLength={responseTextLimit}
            onPaste={shopId ?
              /** 允许在单店追问中将粘贴的文字和附件分别绑定。 */
              (event: ClipboardEvent<HTMLTextAreaElement>): void => paste(event, i) : undefined}
            onChange={
              /** 自填文字不覆盖同一题已经选择的选项。 */
              (event: ChangeEvent<HTMLTextAreaElement>): void => edit(i, { text: event.target.value })
            } placeholder={shopId?"填写你掌握的情况，或附上相关资料…":"填写你掌握的情况…"}/>
        </fieldset>,
      )}
      {shopId && !filesOnly && <button type="button" className={tools.quickMeasure} onClick={
        /** 仅在用户主动选择时打开地图，不解析问题中的关键词。 */
        (): void => setPicker(true)
      }><MapPin size={14}/>在地图上标注门店入口</button>}
    </div>:<textarea aria-label="想分析的经营问题" rows={2} maxLength={chatMessageLimit} value={draft.text}
      onPaste={shopId ?
        /** 单店问题可从剪贴板同时接收文字和文件。 */
        (event: ClipboardEvent<HTMLTextAreaElement>): void => paste(event) : undefined}
      placeholder={hasThread?"继续追问，或补充你观察到的情况…":shopId?"想了解门店的哪些经营变化？":"想了解各家门店的哪些变化？"}
      onKeyDown={e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}
      onChange={e=>update({text:e.target.value})}/>}
    {shopId&&<>{picker&&!filesOnly&&<MapPinPicker shopId={shopId} shopName={shopName} address={address} value={draft.pin??mapPin} valueLabel={draft.pin?"本次会话入口":"已保存入口"}
      onSelect={
        /** 入口仅作为本次单店补充，不修改门店设置。 */
        (pin: ShopMapPin): void => {update({pin});setPicker(false);}
      } onClose={
        /** 取消标注不更改已选资料。 */
        (): void => setPicker(false)
      }/>}
    {pin&&<div className={styles.fileInfo}><MapPin size={14}/><span>{pin.label} · 本次会话</span><button type="button" aria-label="移除入口标注" onClick={
      /** 只移除当前草稿的入口。 */
      (): void => update({pin:undefined})
    }><X size={14}/></button></div>}
    <input hidden ref={localFiles} multiple type="file" accept={acceptedFiles} aria-label="选择本机资料文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    <input hidden ref={capture} type="file" capture="environment" accept={photoAccept} aria-label="拍摄门店照片文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    <input hidden ref={album} type="file" accept={photoAccept} aria-label="选择门店照片文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    {camera&&<DesktopCamera onPhoto={file=>addFiles([file])} onChoose={()=>album.current?.click()} onClose={()=>setCamera(false)}/>}</>}
    </div>
    {error&&<p className={styles.error} role="alert">{error}</p>}
    <div className={styles.controls+" "+tools.footer}><div className={tools.toolsRow}>
      {shopId?<>{space&&<button type="button" className={spaceStyle.add} aria-haspopup="dialog" onClick={()=>{
        const originalRefs=current.current.references;
        space.open({mode:"pick",...getLocation(),selected:originalRefs,
          onChoose:items=>setReferences([...items,...current.current.references.filter(item=>!originalRefs.some(ref=>ref.id===item.id))])});
      }}><Plus size={16}/>添加文件</button>}
      <button type="button" className={field.cameraTrigger} aria-label="从设备上传文件" title="从设备上传文件" onClick={()=>localFiles.current?.click()}><Upload size={17}/></button>
      <button type="button" className={field.cameraTrigger} aria-label="拍摄门店现场" title="拍摄门店现场" onClick={openCamera}><Camera size={17}/></button>
      {maySupplement && <button type="button" className={tools.trigger} aria-label="补录经营数据" aria-haspopup="dialog" onClick={
        /** 仅在单店、门店资料范围内开放补录。 */
        (): void => setEditor("supplement")
      }><ListPlus size={16}/>补录</button>}
      {mayCapture && <button type="button" className={tools.trigger} aria-label="授权自动整理" aria-haspopup="dialog" onClick={
        /** 会话授权与本轮原话均由经营者主动指定。 */
        (): void => setEditor("capture")
      }><NotebookPen size={15}/>整理</button>}</>:<small className={styles.scope}>切换到单店后可添加文件</small>}
    </div><div className={styles.actions}>
      {question&&<button type="button" className={styles.skip} disabled={!!uploads.pending.length} onClick={
        /** 明确跳过仅沿用原问题范围，不提交未确认的回答、位置或新附件。 */
        (): void => void send({ skip: true, clarificationId: question.id, evidenceScope: inheritedScope, message: "本次跳过，按已有资料继续。" })
      }>本次跳过</button>}
      <button disabled={!canSubmit} className={question?styles.continue:styles.send} aria-label={question?"提交补充信息":"发送经营问题"}>{question?"提交并继续":<ArrowUp size={18} aria-hidden/>}</button>
    </div></div>
  </form>
  {editor === "supplement" && maySupplement && <SupplementEditor value={supplement} period={period} asOf={asOf}
    onClose={closeEditor} onApply={
      /** 仅供本轮使用的补录不能与长期整理混用。 */
      (value: Supplement): void => {
        if (!value.saveToShop) setCaptureText("");
        setSupplement(value);
        closeEditor();
      }
    }/>}
  {editor === "capture" && mayCapture && <CaptureEditor shopId={shopId} sessionId={sessionId} value={captureText}
    replying={!!question} onClose={closeEditor} onChange={setCaptureText}/>}
  </>;
}
