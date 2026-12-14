/** 门店经营提问、原生追问与当前草稿的多文件引用。 */
"use client";

import {useCallback,useContext,useEffect,useRef,useState,useSyncExternalStore,type ClipboardEvent,type FormEvent} from "react";
import {ArrowUp,Camera,MapPin,Plus,Upload,X} from "lucide-react";
import type {B1MapRequest} from "@/domain/b1/map-investigation";
import type {ShopMapPin} from "@/domain/shops";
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

export interface Clarification {expiresAt?:string;id?:string;descriptions?:string[];questions:string[];choices?:string[][];multiSelect?:boolean[]}
export interface UserInput {
  message:string;answers?:string[];selections?:string[][];clarificationId?:string;skip?:boolean;
  location?:{label:string;latitude:number;longitude:number};review?:boolean;file?:File;photo?:boolean;map?:B1MapRequest;
  workspaceFileIds?:string[];workspaceFiles?:FileRef[];draftId?:string;attachmentsOnly?:boolean;
}
interface StoredDraft {text:string;answers:string[];selections:string[][];pin?:ShopMapPin;references:DraftFile[]}
const empty:StoredDraft={text:"",answers:[],selections:[],references:[]};
const skipChoices=new Set(["跳过","本次跳过","直接跳过","暂时不补充","不补充，继续分析","本次跳过，按已有资料继续"]);
function businessChoices(choices:string[]=[]){return choices.filter(s=>!skipChoices.has(s.trim().replace(/[。！!]$/,"")));}
function restore(key:string):StoredDraft{
  try{return {...empty,...JSON.parse(sessionStorage.getItem(key)||"{}")};}catch{return empty;}
}
export function clearComposer(key:string){
  try{sessionStorage.removeItem(key);sessionStorage.removeItem(key+":file");}catch{/* 禁用存储仍能发送。 */}
}
interface ComposerProps {
  storageKey:string;question?:Clarification;hasThread:boolean;
  address?:string;shopId:string;shopName:string;mapPin?:ShopMapPin;locationQuestion?:boolean;
  getLocation:()=>SpaceLocation;onSend:(input:UserInput)=>Promise<boolean>;
}
const subscribeHydration=()=>()=>{};
export function ReplyComposer(props:ComposerProps){
  // 草稿含当前标签页私有数据，首次服务端渲染与客户端水合共用空状态。
  const ready=useSyncExternalStore(subscribeHydration,()=>true,()=>false);
  return ready?<DraftComposer {...props}/>:null;
}
function DraftComposer({storageKey,question,hasThread,onSend,address="",shopId,shopName,mapPin,locationQuestion=false,getLocation}:ComposerProps){
  const [draft,setDraft]=useState(()=>restore(storageKey));
  const [error,setError]=useState(""),[picker,setPicker]=useState(false),[camera,setCamera]=useState(false);
  const capture=useRef<HTMLInputElement>(null),album=useRef<HTMLInputElement>(null),localFiles=useRef<HTMLInputElement>(null);
  const sending=useRef(false);
  const space=useContext(SpaceContext);
  const current=useRef(draft);
  const update=useCallback((next:Partial<StoredDraft>)=>{
    const merged={...current.current,...next};current.current=merged;setDraft(merged);
    try{sessionStorage.setItem(storageKey,JSON.stringify(merged));}catch{/* 保留内存草稿。 */}
  },[storageKey]);
  const onUploaded=useCallback((file:FileRef,order:number)=>{
    const existing=current.current.references;
    if(!existing.some(item=>item.id===file.id)){
      const refs=[...existing,{...file,order}];
      update({references:refs.sort((a,b)=>(a.order??0)-(b.order??0))});
    }
  },[update]);
  const uploads=useComposerUploads(storageKey,"/api/merchant/shops/"+encodeURIComponent(shopId)+"/diagnosis/workspace",onUploaded);
  const pending=uploads.jobs;
  const setReferences=useCallback((items:FileRef[])=>{
    const unique=[...new Map(items.map(item=>[item.id,item])).values()];
    if(unique.length+pending.current.length>workspaceAttachmentLimit){setError("每次最多可添加 8 份资料。");return;}
    const previous=new Map(current.current.references.map(file=>[file.id,file.order??0]));
    let order=Math.max(Date.now(),...previous.values(),...pending.current.map(job=>job.order??0));
    setError("");update({references:unique.map(file=>({...file,order:previous.get(file.id)??++order}))});
  },[pending,update]);
  useEffect(()=>space?.register(items=>setReferences([...current.current.references,...items])),[space,setReferences]);
  function addFiles(files:File[]){
    const refs=current.current.references;
    if(files.length)setError(uploads.enqueue(files,getLocation(),refs.length,Math.max(0,...refs.map(file=>file.order??0))));
  }
  function paste(event:ClipboardEvent<HTMLTextAreaElement>,questionIndex?:number){
    const files=clipboardFiles(event.clipboardData);
    if(!files.length)return;
    event.preventDefault();
    const input=event.currentTarget, text=event.clipboardData.getData("text/plain");
    if(text){
      const start=input.selectionStart,end=input.selectionEnd;
      const insertion=text.slice(0,Math.max(0,input.maxLength-input.value.length+end-start));
      const next=input.value.slice(0,start)+insertion+input.value.slice(end);
      if(questionIndex===undefined)update({text:next});
      else{const answers=[...current.current.answers];answers[questionIndex]=next;update({answers});}
      requestAnimationFrame(()=>{if(input.isConnected)input.setSelectionRange(start+insertion.length,start+insertion.length);});
    }
    addFiles(files);
  }
  function openCamera(){
    if(/Android|iPhone|iPad|iPod/i.test(navigator.userAgent)||(navigator.platform==="MacIntel"&&navigator.maxTouchPoints>1))capture.current?.click();else setCamera(true);
  }
  const selected=question?.questions.map((_,i)=>draft.selections[i]||[]);
  const replies=question?.questions.map((_,i)=>draft.answers[i]?.trim()||selected?.[i].join("、")||"");
  const hasFiles=Boolean(draft.references.length||draft.pin);
  const canSubmit=!uploads.pending.length&&(question?Boolean(hasFiles||replies?.every(Boolean)):Boolean(draft.text.trim()||hasFiles));
  function select(i:number,value:string){
    const choices=[...draft.selections],previous=choices[i]||[];
    choices[i]=question?.multiSelect?.[i]?(previous.includes(value)?previous.filter(x=>x!==value):[...previous,value]):(previous[0]===value?[]:[value]);
    update({selections:choices});
  }
  async function send(input:UserInput){
    if(sending.current||pending.current.length)return;
    sending.current=true;
    try{if(await onSend(input)){clearComposer(storageKey);current.current=empty;setDraft(empty);}}
    finally{sending.current=false;}
  }
  function submit(e:FormEvent){
    e.preventDefault();if(!canSubmit)return;
    const lines=question?question.questions.map((_,i)=>[selected?.[i].join("、"),draft.answers[i]?.trim()].filter(Boolean).join(" · ")):[draft.text.trim()];
    const attachmentsOnly=draft.references.length>0 && !draft.pin && !lines.some(Boolean);
    if(attachmentsOnly)lines.push(attachmentOnlyPrompt);
    const point=draft.pin?pinToWgs84(draft.pin):undefined;
    if(draft.pin)lines.push("本次会话的门店入口："+draft.pin.label);
    const answered=replies?.every(Boolean);
    const location=getLocation();
    void send({message:lines.filter(Boolean).join("\n"),attachmentsOnly:draft.references.length?attachmentsOnly:undefined,clarificationId:question?.id,answers:answered?replies:undefined,selections:answered?selected:undefined,
      workspaceFiles:draft.references.length?draft.references.map(toFileRef):undefined,workspaceFileIds:draft.references.length?draft.references.map(x=>x.id):undefined,...(location.draftId?{draftId:location.draftId}:{}),
      location:draft.pin&&point?{label:draft.pin.label,latitude:point.lat,longitude:point.lng}:undefined});
  }
  return <form className={styles.composer} onSubmit={submit}><div className={styles.composerFields}>
    <DraftAttachments files={draft.references} jobs={uploads.pending} shopId={shopId} getLocation={getLocation}
      onRemove={id=>update({references:current.current.references.filter(file=>file.id!==id)})} onCancel={uploads.remove} onRetry={uploads.retry}/>
    {question?<div className={styles.clarify}><h3>你的答复</h3>
      {question.questions.map((item,i)=><fieldset key={i} className={styles.answerGroup} aria-label={item}>
        {question.questions.length>1&&<legend>第 {i+1} 题</legend>}
        {businessChoices(question.choices?.[i]).length>0&&<div className={styles.prompts}>{businessChoices(question.choices?.[i]).map((choice,j)=>question.multiSelect?.[i]?
          <label key={j} className={styles.checkChoice}><input type="checkbox" aria-label={choice} checked={!!selected?.[i].includes(choice)} onChange={()=>select(i,choice)}/>{choice}</label>:
          <button key={j} type="button" aria-pressed={!!selected?.[i].includes(choice)} onClick={()=>select(i,choice)}>{choice}</button>)}</div>}
        <textarea aria-label={item} value={draft.answers[i]||""} rows={2} maxLength={1200} onPaste={e=>paste(e,i)}
          onChange={e=>{const answers=[...draft.answers];answers[i]=e.target.value;update({answers});}} placeholder="填写你掌握的情况，或附上相关资料…"/>
      </fieldset>)}
      {locationQuestion&&<button type="button" className={tools.quickMeasure} onClick={()=>setPicker(true)}><MapPin size={14}/>在地图上标注门店入口</button>}
    </div>:<textarea aria-label="想分析的经营问题" rows={2} maxLength={4000} onPaste={e=>paste(e)} value={draft.text}
      placeholder={hasThread?"继续追问，或补充你观察到的情况…":"想了解门店的哪些经营变化？"}
      onKeyDown={e=>{if(e.key==="Enter"&&!e.shiftKey&&!e.nativeEvent.isComposing){e.preventDefault();e.currentTarget.form?.requestSubmit();}}}
      onChange={e=>update({text:e.target.value})}/>}
    {picker&&<MapPinPicker shopId={shopId} shopName={shopName} address={address} value={draft.pin??mapPin} valueLabel={draft.pin?"本次会话入口":"已保存入口"}
      onSelect={pin=>{update({pin});setPicker(false);}} onClose={()=>setPicker(false)}/>}
    {draft.pin&&<div className={styles.fileInfo}><MapPin size={14}/><span>{draft.pin.label} · 本次会话</span><button type="button" aria-label="移除入口标注" onClick={()=>update({pin:undefined})}><X size={14}/></button></div>}
    <input hidden ref={localFiles} multiple type="file" accept={acceptedFiles} aria-label="选择本机资料文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    <input hidden ref={capture} type="file" capture="environment" accept={photoAccept} aria-label="拍摄门店照片文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    <input hidden ref={album} type="file" accept={photoAccept} aria-label="选择门店照片文件" onChange={e=>{addFiles(Array.from(e.target.files||[]));e.target.value="";}}/>
    {camera&&<DesktopCamera onPhoto={file=>addFiles([file])} onChoose={()=>album.current?.click()} onClose={()=>setCamera(false)}/>}
    {error&&<p className={styles.error} role="alert">{error}</p>}
    </div><div className={styles.controls+" "+tools.footer}><div className={tools.toolsRow}>
      {space&&<button type="button" className={spaceStyle.add} aria-haspopup="dialog" onClick={()=>{
        const originalRefs=current.current.references;
        space.open({mode:"pick",...getLocation(),selected:originalRefs,
          onChoose:items=>setReferences([...items,...current.current.references.filter(item=>!originalRefs.some(ref=>ref.id===item.id))])});
      }}><Plus size={16}/>添加文件</button>}
      <button type="button" className={field.cameraTrigger} aria-label="从设备上传文件" title="从设备上传文件" onClick={()=>localFiles.current?.click()}><Upload size={17}/></button>
      <button type="button" className={field.cameraTrigger} aria-label="拍摄门店现场" title="拍摄门店现场" onClick={openCamera}><Camera size={17}/></button>
    </div><div className={styles.actions}>
      {question&&<button type="button" className={styles.skip} disabled={!!uploads.pending.length} onClick={()=>void send({skip:true,clarificationId:question.id,message:"本次跳过，按已有资料继续。"})}>本次跳过</button>}
      <button disabled={!canSubmit} className={question?styles.continue:styles.send} aria-label={question?"提交补充信息":"发送经营问题"}>{question?"提交并继续":<ArrowUp size={18} aria-hidden/>}</button>
    </div></div>
  </form>;
}
