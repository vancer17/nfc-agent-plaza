/** 门店经营提问、业务追问与当前草稿的多文件引用。 */
"use client";

import {useCallback,useContext,useEffect,useImperativeHandle,useLayoutEffect,useRef,useState,useSyncExternalStore,type ChangeEvent,type ClipboardEvent,type FormEvent,type KeyboardEvent,type ReactElement,type Ref} from "react";
import {ArrowUp,Camera,ChevronDown,FolderOpen,ImagePlus,ListPlus,MapPin,NotebookPen,Paperclip,Plus,Store,Upload,X} from "lucide-react";
import {
  chatMessageLimit, responseTextLimit, type B1Processor, type Clarification, type ClarificationResponse,
  type ClientRun, type EvidenceScope,
} from "@/domain/b1/chat";
import type {ShopMapPin} from "@/domain/shops";
import type { B1Period } from "@/domain/b1/evidence";
import type { Supplement } from "@/domain/b1/supplement";
import { CaptureEditor, SupplementEditor } from "./composer-extras";
import writeStyles from "./write-card.module.css";
import {pinToWgs84} from "@/domain/shop-map";
import {attachmentOnlyPrompt,workspaceAttachmentLimit} from "@/domain/b1/workspace";
import {MapPinPicker} from "@/components/shops/store-pin-picker";
import {clipboardFiles,useComposerUploads,type PendingFile} from "./composer-uploads";
import {DraftAttachments,type DraftFile} from "./draft-attachments";
import {mediaEndpoint} from "./turn-media";
import {acceptedFiles} from "./workspace-upload";
import {DesktopCamera,photoAccept} from "./photo-capture";
import {SpaceContext,toFileRef,type FileRef,type SpaceLocation} from "./space-context";
import styles from "./chat.module.css";
import { ActionMenu } from "./materials-menu";
import tools from "./materials-menu.module.css";


/** 输入区交给运行客户端的用户选择，文件预览信息仅在当前页面使用。 */
export interface UserInput {
  message: string;
  confirmedGoal?: string;
  evidenceScope: EvidenceScope;
  supplement?: Supplement;
  captureText?: string;
  responses?: ClarificationResponse[];
  clarificationId?: string;
  skip?: boolean;
  location?: { label: string; latitude: number; longitude: number };
  pin?: ShopMapPin;
  workspaceFileIds?: string[];
  imageFileIds?: string[];
  workspaceFiles?: FileRef[];
  attachmentsOnly?: boolean;
}
/** 对每题按稳定编号保存草稿，选项重排不影响对应关系。 */
interface StoredDraft {
  text: string;
  responses: ClarificationResponse[];
  references: DraftFile[];
  includeStore?: boolean;
  confirmedGoal?: string;
}
/** 图片按最终资料清单的序号展示，夹在中间的文档也占用序号。 */
interface ImageChoice { file: DraftFile; position: number }
const empty: StoredDraft = { text: "", responses: [], references: [] };
/** 输入区只恢复尚未提交的文字及附件，不允许从本地草稿复原位置或写入许可。 */
function restore(key: string): StoredDraft | undefined {
  try {
    const saved: Partial<StoredDraft> | null = JSON.parse(sessionStorage.getItem(key) || "null");
    if (!saved) return;
    return { text: saved.text ?? "", references: saved.references ?? [], responses: saved.responses ?? [],
      confirmedGoal: saved.confirmedGoal, includeStore: saved.includeStore };
  } catch { return; }
}
/** 已成功或主动停止的草稿不再作为可重发输入出现。 */
export function clearComposer(key:string): void {
  try{sessionStorage.removeItem(key);sessionStorage.removeItem(key+":file");}catch{/* 禁用存储仍能发送。 */}
}
/** 受理后改用会话版本预览。已消耗的追问只能作为普通草稿重新编辑，不重放写入动作。 */
export function bindComposer(from: string, to: string, run: ClientRun, shopId?: string): void {
  const saved = restore(from);
  if (!saved) return;
  const references: DraftFile[] = [];
  if (shopId) {
    for (const id of run.workspaceFileIds ?? []) {
      const file = saved.references.find(
        /** 只恢复已提交且仍在服务端回执中的确定版本。 */
        (item: DraftFile): boolean => item.id === id,
      );
      if (file) references.push({ ...file, url: mediaEndpoint(shopId) + "?" +
        new URLSearchParams({ sessionId: run.sessionId, id, format: "preview" }) });
    }
  }
  const goal = run.original ?? "";
  const reply = run.skipped || run.attachmentsOnly || run.question === goal ? "" : run.question;
  const draft: StoredDraft = {
    text: [goal, reply].filter(Boolean).join("\n"),
    references, responses: [], includeStore: run.evidenceScope === "store",
  };
  try {
    sessionStorage.setItem(to, JSON.stringify(draft));
    if (from !== to) clearComposer(from);
  } catch { /* 原始草稿仍可在当前页面保留。 */ }
}
/** 由会话传入待答事项及其允许的最大资料范围。 */
interface ComposerProps {
  storageKey:string;question?:Clarification;hasThread:boolean;formId?:string;
  period?: B1Period; asOf?: string; sessionId?: string;
  processor?: B1Processor;
  /** 普通续聊保留上轮的文件范围，允许经营者明确切换回门店。 */
  continueRestricted?: boolean;
  inheritedIds?: string[];
  inheritedFiles?: FileRef[];
  reselectRef?: Ref<(files: FileRef[]) => void>;
  rejected?: Pick<UserInput, "supplement" | "captureText" | "pin">;
  address?:string;shopId?:string;shopName:string;mapPin?:ShopMapPin;inheritedScope?:EvidenceScope;
  getLocation:()=>SpaceLocation;onSend:(input:UserInput)=>Promise<boolean>;
}
const subscribeHydration=()=>()=>{};
/** 触屏键盘回车用于换行，桌面窄窗口仍支持快捷发送。 */
function matchMobileKeyboard(): boolean {
  return Boolean(window.matchMedia?.("(pointer: coarse)").matches || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent));
}
/** 未开通时只呈现输入区，不初始化上传、附件监听或草稿提交。 */
export function InactiveComposer({allShops=false}:{allShops?:boolean}): ReactElement {
  return <div className={styles.composer+" "+styles.inactive}>
    {!allShops && <button type="button" disabled className={styles.add} aria-label="添加资料"><Plus size={23}/></button>}
    <textarea className={styles.message} disabled rows={1} aria-label="想分析的经营问题"
      placeholder={allShops ? "跨店诊断暂不可用" : "智能诊断暂不可用"}/>
    <button type="button" disabled className={styles.send} aria-label="发送经营问题"><ArrowUp size={22} aria-hidden/></button>
  </div>;
}
/** 浏览器水合后才读取该经营者在本标签页的草稿。 */
export function ReplyComposer(props:ComposerProps):ReactElement|null{
  // 草稿含当前标签页私有数据，首次服务端渲染与客户端水合共用空状态。
  const ready = useSyncExternalStore(subscribeHydration,
    /** 浏览器完成水合后可读取当前标签页的输入。 */
    (): boolean => true,
    /** 服务端没有本地草稿。 */
    (): boolean => false,
  );
  // 处理方变更后恢复普通草稿，要求经营者重新选择允许发送的画面。
  return ready?<DraftComposer key={props.processor?.id} {...props}/>:null;
}
/** 结合当前追问与已选择的文件组装提交，位置必须由经营者主动标注。 */
function DraftComposer({
  storageKey, question, hasThread, formId, onSend, address = "", shopId, shopName, mapPin,
  inheritedScope = "store", getLocation, period, asOf, sessionId, rejected, processor,
  inheritedIds = [], inheritedFiles = [], reselectRef, continueRestricted = false,
}: ComposerProps): ReactElement {
  const [draft,setDraft]=useState(
    /** 跨店草稿移除所有单店专属信息。 */
    (): StoredDraft => {
      const saved = restore(storageKey);
      if (!shopId) return { ...saved, text: saved?.text ?? "", responses: saved?.responses ?? [], references: [] };
      // 同一会话可能已在其他设备切到仅文件，旧草稿里的门店选项不代表本轮同意。
      if (saved) return continueRestricted ? { ...saved, includeStore: false } : saved;
      const references = inheritedIds.map(
        /** 已失效的原版本保留序号，未明确移除前阻止继续提交。 */
        (id: string, order: number): DraftFile => {
          const file = inheritedFiles.find(
            /** 以版本编号核实本问可以继续访问的资料。 */
            (item: FileRef): boolean => item.id === id,
          );
          return { ...(file ?? { id, title: "原文件 " + (order + 1) + " 不可用" }), order };
        },
      );
      return { ...empty, references, includeStore: !continueRestricted && inheritedScope === "store" };
  });
  const [error,setError]=useState(""),[picker,setPicker]=useState(false),[camera,setCamera]=useState(false);
  // 写入权限只存在于本次编辑，不从本地存储或其他会话恢复。
  const [editor, setEditor] = useState<"supplement" | "capture">();
  const [supplement, setSupplement] = useState<Supplement | undefined>(rejected?.supplement);
  const [marked, setMarked] = useState<ShopMapPin | undefined>(rejected?.pin);
  const [captureText, setCaptureText] = useState(rejected?.captureText ?? "");
  // 画面许可仅存在于当前输入框，不能从草稿、历史消息或预览状态恢复。
  const [allowedImages, setAllowedImages] = useState<string[]>([]);
  const imagePicker = useRef<HTMLFieldSetElement>(null);
  /** 取消单店专属操作，切回含门店的范围时需要重新指定。 */
  const clearExtras = useCallback(
    /** 关闭可能仍在编辑的授权框并释放尚未发送的内容。 */
    (): void => {
      setEditor(undefined); setSupplement(undefined); setCaptureText(""); setMarked(undefined); setPicker(false);
      setAllowedImages([]);
    }, [],
  );
  /** 取消编辑不影响此前已附到本轮的内容。 */
  function closeEditor(): void { setEditor(undefined); }
  const capture=useRef<HTMLInputElement>(null),album=useRef<HTMLInputElement>(null),localFiles=useRef<HTMLInputElement>(null);
  const sending=useRef(false), mounted=useRef(true);
  const space=useContext(SpaceContext);
  const current=useRef(draft);
  const update=useCallback(
    /** 连续上传和编辑以最近草稿为准，已开始提交后忽略旧资料面板的迟到选择。 */
    (next:Partial<StoredDraft>): void => {
    if (!mounted.current || sending.current) return;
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
    (items: FileRef[], queued: PendingFile[]): void => {
    const unique = new Map<string, FileRef>();
    for (const file of items) unique.set(file.id, file);
    if (unique.size + queued.length > workspaceAttachmentLimit) {
      setError("每次最多可添加 " + workspaceAttachmentLimit + " 份资料。");
      return;
    }
    const previous = new Map<string, number>();
    let order = Date.now();
    for (const [i, file] of current.current.references.entries()) {
      previous.set(file.id, file.order ?? i);
      order = Math.max(order, file.order ?? i);
    }
    order = Math.max(order, ...queued.map(
      /** 尚未上传完成的文件仍占用选择时的序号。 */
      (job: PendingFile): number => job.order ?? 0,
    ));
    const references: DraftFile[] = [];
    let includeStore = current.current.includeStore;
    for (const file of unique.values()) {
      if (!previous.has(file.id)) { includeStore = false; clearExtras(); }
      references.push({ ...file, order: previous.get(file.id) ?? ++order });
    }
    references.sort(
      /** 重选旧文件不改变原文件序号，上传和资料选择共用同一顺序。 */
      (left: DraftFile, right: DraftFile): number => (left.order ?? 0) - (right.order ?? 0),
    );
    if (references.length < previous.size) clearExtras();
    setError("");
    update({ references, includeStore, confirmedGoal: undefined });
  },[update,clearExtras]);
  useImperativeHandle(reselectRef,
    /** 向原问题提供重新选图入口，仅追加当前会话仍可读的版本。 */
    (): ((files: FileRef[]) => void) =>
      /** 不代填原问题，不恢复旧许可，保留已编辑的本问文字。 */
      (files: FileRef[]): void => {
        setAllowedImages([]);
        setReferences([...current.current.references, ...files], pending.current);
        requestAnimationFrame(
          /** 在手机输入区内定位到本轮需要逐张确认的选择。 */
          (): void => imagePicker.current?.focus(),
        );
      }, [setReferences, pending],
  );
  useEffect(
    /** 浏览资料面板时允许追加引用，按选择结束时的实际排队数量校验。 */
    (): (() => void) => {
      mounted.current = true;
      const unsubscribe = space?.register(
        /** 保留异步上传已完成的引用。 */
        (items: FileRef[]): void => setReferences([...current.current.references, ...items], pending.current),
      );
      /** 资料面板可能仍持有旧回调，卸载后不能再写入草稿。 */
      return (): void => { mounted.current = false; unsubscribe?.(); };
    }, [space, setReferences, pending],
  );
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
  const chooseScope = withFiles || continueRestricted || draft.includeStore === false;
  const filesOnly = inheritedScope === "selectedFiles" || (chooseScope && draft.includeStore !== true);
  const evidenceScope = filesOnly ? "selectedFiles" : "store";
  const selected = new Set<string>();
  for (const file of draft.references) selected.add(file.id);
  const unavailable = inheritedIds.some(
    /** 草稿中的旧地址不应使丢失权限的版本再次可用。 */
    (id: string): boolean => selected.has(id) && !inheritedFiles.some(
      /** 显式提交前核对原版本仍在本次检索清单中。 */
      (file: FileRef): boolean => file.id === id,
    ),
  );
  const removed = inheritedIds.some(
    /** 替换或删除版本均不能让旧题干与旧答案进入新上下文。 */
    (id: string): boolean => !selected.has(id),
  );
  const narrowed = Boolean(question && (inheritedScope !== evidenceScope || removed));
  const pin = filesOnly || narrowed ? undefined : marked;
  const maySupplement = shopId && !filesOnly && !narrowed && period && asOf;
  const mayCapture = shopId && sessionId && !filesOnly && !narrowed && (!supplement || supplement.saveToShop);
  const answered = responses?.some(
    /** 允许部分作答，至少一题有文字或选项即可继续。 */
    (item: ClarificationResponse): boolean => Boolean(item.text.trim() || item.choiceIds.length),
  );
  const added = draft.references.some(
    /** 原文件已随问题展示，单纯继承这些版本不能代替答复。 */
    (file: DraftFile): boolean => !inheritedIds.includes(file.id),
  );
  // 固定使用最终文件序号，独立于用户勾选的先后顺序。
  const photos: ImageChoice[] = [];
  const imageFileIds: string[] = [];
  for (const [index, file] of draft.references.entries()) {
    if (!file.mime?.startsWith("image/")) continue;
    photos.push({ file, position: index + 1 });
    if (processor && allowedImages.includes(file.id)) imageFileIds.push(file.id);
  }
  const onlyPreviews = withFiles && photos.length === draft.references.length && !imageFileIds.length;
  const canSubmit = !uploads.pending.length && !unavailable && (!filesOnly || withFiles) && Boolean(
    narrowed ? draft.confirmedGoal?.trim() : (added && !onlyPreviews) || imageFileIds.length || pin || (maySupplement && supplement) ||
      (question ? answered : draft.text.trim() || (mayCapture && captureText)),
  );

  /** 收窄本轮范围，临时补录和入口标注不会随附件提交。 */
  function selectFilesOnly(): void {
    clearExtras();
    update({ includeStore: false, confirmedGoal: undefined });
  }
  /** 只有显式操作可以允许本轮混用已选择文件和门店资料。 */
  function selectStore(): void {
    if (inheritedScope === "store") update({ includeStore: true, confirmedGoal: undefined });
  }

  /** 浏览资料空间时只合并明确选入的版本，保留输入区的并发增删。 */
  function pickFiles(): void {
    if (!space) return;
    const originalRefs=current.current.references;
    space.open({mode:"pick",...getLocation(),selected:originalRefs,
      /** 宽屏下合并文件面板与输入框各自的增删，任何一边刚移除的旧文件都不能复活。 */
      onChoose(items: FileRef[]): void {
        const original = new Set<string>(), selected = new Set<string>();
        const next: FileRef[] = [];
        for (const file of originalRefs) original.add(file.id);
        for (const file of items) selected.add(file.id);
        for (const file of current.current.references) {
          if (!original.has(file.id) || selected.has(file.id)) next.push(file);
        }
        for (const file of items) if (!original.has(file.id)) next.push(file);
        setReferences(next, pending.current);
      },
    });
  }

  const messageBox = useRef<HTMLTextAreaElement>(null);
  const expanded = Boolean(chooseScope || uploads.pending.length || question || pin || supplement || captureText || error);
  useLayoutEffect(
    /** 按单行可用宽度测量换行，保持同一个文本节点、光标与中文输入法状态。 */
    (): (() => void) | undefined => {
      const box = messageBox.current;
      const form = box?.form;
      if (!box || !form) return;
      /** 只观察外层宽度，避免编辑器高度变化反复触发测量。 */
      function size(): void {
        if (!box || !form) return;
        const scroll = box.scrollTop;
        form.dataset.tall = "false";
        box.style.height = "24px";
        const tall = box.scrollHeight > 26;
        form.dataset.tall = String(tall);
        box.style.height = Math.min(122, Math.max(24, box.scrollHeight)) + "px";
        if (box.scrollHeight > 122) box.scrollTop = scroll;
      }
      size();
      const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(size);
      if (form.parentElement) observer?.observe(form.parentElement);
      box.addEventListener("focus", size);
      box.addEventListener("blur", size);
      /** 停止观察本次输入，避免对已切换的会话测量。 */
      return (): void => {
        observer?.disconnect();
        box.removeEventListener("focus", size);
        box.removeEventListener("blur", size);
      };
    }, [draft.text, expanded, question],
  );

  /** 桌面回车发送，手机软键盘回车换行，保留 Shift 和输入法确认键。 */
  function onMessageKey(event: KeyboardEvent<HTMLTextAreaElement>): void {
    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing || event.keyCode === 229 ||
      matchMobileKeyboard()) return;
    event.preventDefault();
    event.currentTarget.form?.requestSubmit();
  }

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
    if ((!canSubmit && !prompt) || (filesOnly && !withFiles) || unavailable) return;
    if (prompt && !draft.text) update({ text: prompt });
    const lines: string[] = [];
    const replies: ClarificationResponse[] = [];
    const confirmedGoal = narrowed ? draft.confirmedGoal?.trim() : undefined;
    if (narrowed) {
      if (!confirmedGoal) return;
      lines.push(confirmedGoal);
    } else if (question && responses) {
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
    if (pin && !lines.length) lines.push("请结合本轮标注的门店入口分析。");
    const attachmentsOnly = withFiles && !lines.length;
    const message = attachmentsOnly ? attachmentOnlyPrompt : lines.join("\n");
    if (message.length > chatMessageLimit) {
      setError("选项与补充文字合计不能超过 " + chatMessageLimit + " 字，请精简后再提交。");
      return;
    }
    if (matchMobileKeyboard()) messageBox.current?.blur();
    void send({
      message,
      evidenceScope,
      ...(maySupplement && supplement ? { supplement } : {}),
      ...(mayCapture && captureText ? { captureText } : {}),
      ...(question ? { clarificationId: question.id, skip: false, ...(narrowed ? { confirmedGoal } : { responses: replies }) } : {}),
      ...(withFiles || inheritedIds.length ? {
        attachmentsOnly,
        ...(imageFileIds.length ? { imageFileIds } : {}),
        workspaceFiles: draft.references.map(toFileRef),
        workspaceFileIds: draft.references.map(
          /** 提交时只携带服务端已签发的引用编号。 */
          (file: DraftFile): string => file.id,
        ),
      } : {}),
      pin, location: pin && point ? { label: pin.label, latitude: point.lat, longitude: point.lng } : undefined,
    });
  }
  return <><form id={formId} className={styles.composer} data-expanded={expanded} onSubmit={submit}>
    {shopId && <ActionMenu className={styles.add} label="添加资料" heading="添加到本轮" trigger={<Plus size={23} aria-hidden/>}>
      <button type="button" onClick={openCamera}><Camera/>拍摄门店现场</button>
      <button type="button" onClick={
        /** 在移动端允许从相册挑选，不主动调用摄像头。 */
        (): void => album.current?.click()
      }><ImagePlus/>从相册选择</button>
      {!space?.compact && <button type="button" onClick={
        /** 本机文件复用当前草稿的上传队列。 */
        (): void => localFiles.current?.click()
      }><Upload/>从设备上传文件</button>}
      {space && <button type="button" onClick={pickFiles} aria-haspopup="dialog">
        {space.compact ? <><Paperclip/>文件</> : <><FolderOpen/>添加资料空间文件</>}
      </button>}
      {maySupplement && <button type="button" aria-haspopup="dialog" onClick={
        /** 仅在单店、门店资料范围内开放补录。 */
        (): void => setEditor("supplement")
      }><ListPlus/>补录经营数据</button>}
      {mayCapture && <button type="button" aria-haspopup="dialog" onClick={
        /** 会话授权与本轮原话均由经营者主动指定。 */
        (): void => setEditor("capture")
      }><NotebookPen/>授权自动整理</button>}
    </ActionMenu>}
    <div className={styles.composerFields}>
    {shopId&&<DraftAttachments files={draft.references} jobs={uploads.pending} shopId={shopId} getLocation={getLocation}
      inheritedIds={question ? inheritedIds : undefined}
      onRemove={
        /** 提交时以界面所见清单为准，包括移除所有已附文件的情况。 */
        (id: string): void => setReferences(current.current.references.filter(
          /** 移除对应版本，保留同名的其他版本。 */
          (file: DraftFile): boolean => file.id !== id,
        ), pending.current)
      } onCancel={uploads.remove} onRetry={uploads.retry}/>}
    {unavailable && <p className={styles.scopeHint} role="alert">原文件不可用，请重新读取或移除后再继续。</p>}
    {shopId && chooseScope && inheritedScope === "store" ? (
      <fieldset className={styles.scopePicker}>
        <legend className={styles.srOnly}>本轮资料范围</legend>
        <label><input type="radio" name="evidenceScope" checked={filesOnly} onChange={selectFilesOnly}/>仅用选中文件</label>
        <label><input type="radio" name="evidenceScope" checked={!filesOnly} onChange={selectStore}/>{withFiles ? "同时使用门店资料" : "改用本店资料"}</label>
      </fieldset>
    ) : question && <p className={styles.scopeHint}>
      {filesOnly ? withFiles ? "沿用原问题范围，仅用选中文件" : "请添加文件，仅使用所选资料" :
        shopId ? "沿用原问题范围，使用本店资料" : "沿用原问题范围，使用所有门店的经营资料"}
    </p>}
    {!question && !withFiles && filesOnly && <p className={styles.scopeHint}>请重新选择文件，或明确改用本店资料。</p>}
    {!!photos.length && (processor ? <fieldset className={styles.imagePicker} ref={imagePicker} tabIndex={-1}>
      <legend>本问发送给 {processor.label} 的图片</legend>
      <div className={styles.imageChoices}>{photos.map(
        /** 每个复选框只控制一个明确版本，文件名可相同。 */
        ({ file, position }: ImageChoice): ReactElement =>
          <label key={file.id}>
            <input type="checkbox" checked={imageFileIds.includes(file.id)} onChange={
              /** 从当前有序清单切换许可，取消勾选不影响附件本身。 */
              (event: ChangeEvent<HTMLInputElement>): void => {
                const next = new Set(imageFileIds);
                if (event.target.checked) next.add(file.id);
                else next.delete(file.id);
                setAllowedImages([...next]);
              }
            }/>
            <span>{position}. {file.title}{file.version && " · v" + file.version}</span>
          </label>,
      )}</div>
      <div className={styles.imageActions}>
        <button type="button" onClick={
          /** 只同意当前列出的图片，后续新上传的文件没有许可。 */
          (): void => setAllowedImages(photos.map(
            /** 精确到已上传的文件版本。 */
            ({ file }: ImageChoice): string => file.id,
          ))
        }>允许本问分析{photos.length > 1 ? "全部 " + photos.length + " 张图片" : "所选图片"}</button>
        <button type="button" onClick={
          /** 只撤销尚未提交的画面许可，保留文字和文件。 */
          (): void => setAllowedImages([])
        }>不发送图片继续</button>
      </div>
      <p aria-live="polite">{imageFileIds.length
        ? "将发送 " + imageFileIds.length + " 张图片。本问分析中可能重复发送，停止诊断可撤回授权，已发送的内容无法追回。"
        : "未勾选的图片仅供预览，可用文字或其他资料继续提问。"}</p>
    </fieldset> : <p className={styles.scopeHint}>图片仅供预览，暂时无法确认处理方。可用文字或其他资料继续提问。</p>)}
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
    {narrowed ? <div className={styles.clarify}>
      <fieldset className={styles.answerGroup}>
        <legend>资料范围已改变，请重新说明要分析的问题</legend>
        <textarea aria-label="确认本次分析目标" rows={2} maxLength={chatMessageLimit} value={draft.confirmedGoal ?? ""}
          placeholder="仅填写这次允许使用的内容，不会带入之前的问答。"
          onChange={
            /** 仅本次手动输入的目标可进入收窄后的上下文。 */
            (event: ChangeEvent<HTMLTextAreaElement>): void => update({ confirmedGoal: event.target.value })
          }/>
      </fieldset>
    </div> : question && responses ? <div className={styles.clarify}><h3>你的答复</h3>
      {shopId && !filesOnly && <p className={styles.scope}>上轮的临时补录和入口标注不会沿用，如需使用请重新补录或标注。</p>}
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
    </div>:<textarea ref={messageBox} className={styles.message} aria-label="想分析的经营问题" rows={1} maxLength={chatMessageLimit} value={draft.text}
      onPaste={shopId ?
        /** 单店问题可从剪贴板同时接收文字和文件。 */
        (event: ClipboardEvent<HTMLTextAreaElement>): void => paste(event) : undefined}
      placeholder={hasThread?"继续追问":shopId?"想了解哪些经营变化？":"想了解各家门店的哪些变化？"}
      onKeyDown={onMessageKey} onChange={
        /** 只更新未发送的普通问题。 */
        (event: ChangeEvent<HTMLTextAreaElement>): void => update({ text: event.target.value })
      }/>}
    {shopId&&<>{picker&&!filesOnly&&!narrowed&&<MapPinPicker shopId={shopId} shopName={shopName} address={address} value={marked??mapPin} valueLabel={marked?"本轮入口":"已保存入口"}
      onSelect={
        /** 入口仅作为本次单店补充，不修改门店设置。 */
        (pin: ShopMapPin): void => {setMarked(pin);setPicker(false);}
      } onClose={
        /** 取消标注不更改已选资料。 */
        (): void => setPicker(false)
      }/>}
    {pin&&<div className={styles.fileInfo}><MapPin size={14}/><span>{pin.label} · 仅本轮使用</span><button type="button" aria-label="移除入口标注" onClick={
      /** 只移除当前草稿的入口。 */
      (): void => setMarked(undefined)
    }><X size={14}/></button></div>}
    <input hidden ref={localFiles} multiple type="file" accept={acceptedFiles} aria-label="选择本机资料文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    <input hidden ref={capture} type="file" capture="environment" accept={photoAccept} aria-label="拍摄门店照片文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    <input hidden ref={album} type="file" accept={photoAccept} aria-label="选择门店照片文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    {camera&&<DesktopCamera onPhoto={file=>addFiles([file])} onChoose={()=>album.current?.click()} onClose={()=>setCamera(false)}/>}</>}
    {error&&<p className={styles.error} role="alert">{error}</p>}
    </div>
    <ActionMenu className={styles.scopeButton} label="资料使用说明" heading="本轮资料范围" trigger={<>
      {filesOnly ? "仅选文件" : shopId ? "本店资料" : "所有门店"}<ChevronDown size={15}/>
    </>}>
      {shopId && inheritedScope === "store" && <>
        <button type="button" aria-pressed={!filesOnly} onClick={selectStore}><Store/>本店资料</button>
        {(withFiles || space) && <button type="button" aria-pressed={filesOnly} onClick={withFiles ? selectFilesOnly : pickFiles}>
          <Paperclip/>仅选文件
        </button>}
      </>}
      <p>{filesOnly ? "仅用选中文件" : shopId ? "本问使用本店资料" : "本问使用所有门店的经营资料"}</p>
      <p>接收方 · {processor?.label ?? "主模型"}</p>
      <p>提交的文字、{shopId && "所选文件名、"}获准的工具结果将发送给模型。</p>
      {shopId && <p>选中的新文件在发送时保存到会话。移除附件只取消本次引用，使用本店资料时仍可查询已保存的文件。</p>}
      {asOf && <p>统计截止 {new Date(asOf).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" })}（北京时间）</p>}
      {!shopId && <p>切换到单店后可添加文件。</p>}
      <button type="button">关闭说明</button>
    </ActionMenu>
    <div className={styles.actions}>
      {question && !narrowed && <button type="button" className={styles.skip} disabled={!!uploads.pending.length || unavailable} onClick={
        /** 明确跳过仅沿用原问题范围，不提交未确认的回答、位置或新附件。 */
        (): void => void send({ skip: true, clarificationId: question.id, evidenceScope: inheritedScope, message: "本次跳过，按已有资料继续。" })
      }>本次跳过</button>}
      <button disabled={!canSubmit} className={question?styles.continue:styles.send} aria-label={question?"提交补充信息":"发送经营问题"}>{question?"提交并继续":<ArrowUp size={22} aria-hidden/>}</button>
    </div>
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
