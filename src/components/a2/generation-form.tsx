/** 从创意、方向或可选参考图开始创作，母版随当前出片入口保存创作设置。 */
"use client";

import Image from "next/image";
import { useEffect, useRef, useState } from "react";
import { BookmarkPlus, Check, Clapperboard, FilePenLine, ImagePlus, Plus, Trash2, X, Sparkles, Frame } from "lucide-react";
import type { A2Asset } from "@/domain/a2/model";
import { A2_PHOTO_ROLE_LABELS, type A2GenerationJob, type A2GenerationPhoto, type GenerationInput } from "@/domain/a2/generation";
import { createAnonymousId } from "@/lib/anonymous-id";
import { A2_FILMING_STYLES, type CreativeTemplate } from "@/domain/a2/creative-templates";
import { deleteCreativeTemplate, loadCreativeTemplates, saveCreativeTemplate } from "./creative-templates-client";
import { useContentScope } from "./content-scope";
import type { UploadResult } from "./studio-media";
export type { UploadResult } from "./studio-media";
export type { GenerationInput } from "@/domain/a2/generation";
import shared from "./studio.module.css";
import styles from "./generation.module.css";

export type GenerationPhoto = A2GenerationPhoto;
export type GenerationLogo = Pick<GenerationPhoto, "id" | "name" | "url">;
type CustomerRole = A2GenerationPhoto["role"];
interface FormProps {
  merchantId: string;
  merchantName: string;
  assets: A2Asset[];
  photos: GenerationPhoto[];
  logos: GenerationLogo[];
  retryJob?: Pick<A2GenerationJob, "intent" | "referenceCount">;
  busy: boolean;
  /** 本次建单失败时在提交操作旁显示原因，保留已有选择。 */
  submitError?: string;
  onUpload: (files: File[]) => Promise<UploadResult>;
  onStart: (input: GenerationInput) => void;
}

const filmingStyles = A2_FILMING_STYLES;
const photoLimit = 4;
const stylePrefix = "创作风格：";

/** 失败后只恢复记录中的方向和想法。不要把另一条短片的图片或片尾带入当前任务。 */
function retrySettings(intent: string): Pick<CreativeTemplate, "style" | "brief"> {
  const [first, ...rest] = intent.split("\n");
  const style = filmingStyles.find(option => option !== "自由发挥" && first === stylePrefix + option);
  return { style: style ?? "自由发挥", brief: style ? rest.join("\n") : intent };
}

function PhotoOption({ photo, label, selected, disabled, onClick }: {
  photo: Pick<A2Asset, "id" | "name" | "url">; label?: string;
  selected: boolean; disabled: boolean; onClick: () => void;
}) {
  return <button type="button" aria-pressed={selected} disabled={disabled}
    className={styles.photo} onClick={onClick} aria-label={[photo.name, label].filter(Boolean).join(" · ")}>
    <span className={styles.thumb}><Image unoptimized src={photo.url} alt="" width={128} height={94} />
      <span className={styles.mark} aria-hidden="true">{selected && <Check size={13}/>}</span>
    </span>
    <span className={styles.photoName}>{photo.name}</span>
    {label && <span className={styles.role}>{label}</span>}
  </button>;
}

/** 编辑创作内容并发出建单意图，未收到任务编号前由表单保留所有选择。 */
export function GenerationForm({ merchantId, merchantName, assets, photos, logos, retryJob, busy, submitError, onUpload, onStart }: FormProps): React.JSX.Element {
  const scope = useContentScope();
  const picker = useRef<HTMLDialogElement>(null);
  const submitPanel = useRef<HTMLDivElement>(null);
  useEffect(/** 手机端错误提示展开后滚到提交区域，避免悬浮栏遮住素材和创作设置。 */ (): void => {
    if (submitError) submitPanel.current?.scrollIntoView?.({block:"nearest"});
  }, [submitError]);
  const [source, setSource] = useState<"private" | "store">("private");
  const [previewId, setPreviewId] = useState("");
  const [customer, setCustomer] = useState<string[]>([]);
  const [customerRoles, setCustomerRoles] = useState<Record<string, CustomerRole>>({});
  const [merchant, setMerchant] = useState<string[]>([]);
  const initial = retrySettings(retryJob?.intent ?? "");
  const [style, setStyle] = useState<CreativeTemplate["style"]>(initial.style);
  const [brief, setBrief] = useState(initial.brief);
  const [shopName, setShopName] = useState(false);
  const [logo, setLogo] = useState("");
  const [storedTemplates, setTemplates] = useState<CreativeTemplate[]>([]);
  const [templateLoadedFor, setTemplateLoadedFor] = useState("");
  const [templateError, setTemplateError] = useState("");
  const [templateAttempt, setTemplateAttempt] = useState(0);
  const [savingTemplate, setSavingTemplate] = useState(false);
  const templates = templateLoadedFor === merchantId ? storedTemplates : [];
  const templatesLoading = templateLoadedFor !== merchantId;
  useEffect(() => {
    const controller = new AbortController();
    loadCreativeTemplates(merchantId, controller.signal, scope).then(items => {
      if (!controller.signal.aborted) { setTemplates(items); setTemplateLoadedFor(merchantId); setTemplateError(""); }
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) {
        setTemplates([]); setTemplateLoadedFor(merchantId);
        setTemplateError(error instanceof Error ? error.message : "暂时无法读取母版，请重试。");
      }
    });
    return () => controller.abort();
  }, [merchantId, templateAttempt, scope]);
  const [templateId, setTemplateId] = useState("");
  const [naming, setNaming] = useState(false);
  const [templateName, setTemplateName] = useState("");
  const [uploading, setUploading] = useState(false);
  const [message, setMessage] = useState("");
  const personal = assets.filter(asset => asset.kind === "image");
  const selectedCustomer = customer.filter(id => personal.some(asset => asset.id === id));
  const selectedMerchant = merchant.filter(id => photos.some(photo => photo.id === id));
  const count = selectedCustomer.length + selectedMerchant.length;
  const disabled = uploading || busy;
  const intent = [style === "自由发挥" ? "" : stylePrefix + style, brief.trim()].filter(Boolean).join("\n");

  function clearPhotos() {
    setMerchant([]); setCustomer([]); setCustomerRoles({}); setPreviewId(""); setMessage("");
  }

  function toggle(id: string, mine: boolean) {
    const ids = mine ? selectedCustomer : selectedMerchant;
    const next = ids.includes(id) ? ids.filter(item => item !== id) : [...ids, id];
    if (next.length > ids.length && count >= photoLimit) return;
    (mine ? setCustomer : setMerchant)(next);
  }

  async function upload(files: File[]) {
    if (!files.length) return;
    setUploading(true);
    setMessage("");
    try {
      const { uploaded, failures } = await onUpload(files);
      const remaining = photoLimit - count;
      setCustomer([...selectedCustomer, ...uploaded.slice(0, remaining).map(a => a.id)]);
      setMessage([
        uploaded.length > remaining ? "照片已上传。每条短片最多选 4 张，可在下方更换。" : "",
        ...failures,
      ].filter(Boolean).join(" "));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "上传失败，请再试一次。");
    } finally { setUploading(false); }
  }

  function submit(mode: GenerationInput["mode"]) {
    if (disabled) return;
    const roles = Object.fromEntries(selectedCustomer.filter(id => customerRoles[id] && customerRoles[id] !== "subject")
      .map(id => [id, customerRoles[id]]));
    onStart({
      intent, mode, ...(count === 0 && !intent ? { autoCreative: true } : {}),
      customerAssetIds: selectedCustomer, merchantPhotoIds: selectedMerchant,
      ...(Object.keys(roles).length ? { customerRoles: roles } : {}),
      overlay: { shopName, ...(logo ? { logoPhotoId: logo } : {}) },
    });
  }

  function applyTemplate(id: string) {
    setTemplateId(id);
    const t = templates.find(item => item.id === id);
    if (!t) return;
    setStyle(t.style); setBrief(t.brief); setShopName(t.shopName);
    setMessage("");
  }

  async function saveTemplate() {
    const name = templateName.trim();
    if (!name || savingTemplate || templatesLoading || templateError) return;
    const prior = templates.find(t => t.name === name);
    const template = { id: prior?.id || createAnonymousId(), name, style, brief, shopName };
    setSavingTemplate(true);
    try {
      setTemplates(await saveCreativeTemplate(merchantId, template, scope));
      setTemplateId(template.id); setNaming(false); setTemplateName("");
      setMessage(scope === "merchant" ? "母版已保存，可在本店继续套用。" : "母版已保存，可在本次会话内继续套用。");
    } catch (error) { setMessage(error instanceof Error ? error.message : "母版暂未保存成功，请重试。"); }
    finally { setSavingTemplate(false); }
  }

  async function removeTemplate() {
    if (!templateId || savingTemplate || !window.confirm("删除选中的创作母版？")) return;
    setSavingTemplate(true);
    try { setTemplates(await deleteCreativeTemplate(merchantId, templateId, scope)); setTemplateId(""); }
    catch (error) { setMessage(error instanceof Error ? error.message : "母版暂未删除成功，请重试。"); }
    finally { setSavingTemplate(false); }
  }

  const selected = [
    ...selectedCustomer.map(id => ({photo: personal.find(p => p.id === id)!, mine:true, role:customerRoles[id] || "subject" as CustomerRole})),
    ...selectedMerchant.map(id => ({photo: photos.find(p => p.id === id)!, mine:false, role:photos.find(p => p.id === id)!.role})),
  ];
  const preview = selected.find(item => item.photo.id === previewId) || selected[0];

  return <fieldset className={styles.form} disabled={disabled} aria-label="生成短片设置">
    <div className={styles.controls}>
    <div className={styles.formHeading}>
      <div className={styles.sectionHeading}><h2>创作短片</h2><span className={styles.mobileOnly}>9:16 · 12 秒</span></div>
      <p>选个方向、写下想法，或直接交给 AI。{!preview && <span className={styles.mobileOnly}>无图时画面可能与实景不同。</span>}</p>
    </div>
    {retryJob && <p className={styles.hint} role="status">请核对拍摄想法和片尾设置。{retryJob.referenceCount ? "上次的照片未带入，如需参考请重新选择。" : ""}</p>}
    <section className={styles.direction}>
      <h3>拍摄方向</h3>
      <div className={styles.styles} role="group" aria-label="拍摄方向">
        {filmingStyles.map(option => <button key={option} type="button" aria-pressed={style === option}
          onClick={() => {setStyle(option); setTemplateId("");}}>{option === "自由发挥" ? "AI 自由发挥" : option}</button>)}
      </div>
      <label className={shared.field}>
        <span>拍摄想法 <small className={styles.optional}>选填</small></span>
        <textarea maxLength={750} rows={3} value={brief} placeholder="例如：从窗边的座位慢慢推近桌上的一碗热面，保留店里的声音。"
          onChange={e => {setBrief(e.target.value); setTemplateId("");}}/>
      </label>
    </section>
    <section className={styles.inputs}>
      <div className={styles.sectionHeading}>
        <h3>参考素材 <small className={styles.optional}>可选</small></h3>
        <span><span aria-live="polite">已选 {count} / {photoLimit}</span>
          {count > 0 && <button type="button" className={styles.clear} onClick={clearPhotos}>清空照片</button>}
        </span>
      </div>
      {selected.length > 0 && <ul className={styles.selectedList}>{selected.map(({photo, mine, role}) => <li key={photo.id}>
        <Image unoptimized src={photo.url} alt="" width={56} height={56}/>
        <div><strong>{photo.name}</strong><small>{mine ? "我的照片" : "门店提供"} · {A2_PHOTO_ROLE_LABELS[role]}</small></div>
        {mine && <select aria-label={photo.name + "的参考用途"} value={role} onChange={e => setCustomerRoles(old => ({...old, [photo.id]:e.target.value as CustomerRole}))}>
          <option value="subject">主体参考</option><option value="environment">环境参考</option><option value="storefront">门头参考</option></select>}
        <button type="button" className={styles.remove} aria-label={"移除" + photo.name} onClick={() => toggle(photo.id, mine)}><X size={15}/></button>
      </li>)}</ul>}
      <button type="button" className={styles.addMedia} onClick={() => picker.current?.showModal()}><ImagePlus size={18}/>选择或上传照片</button>
      <dialog ref={picker} className={styles.picker} aria-label="选择参考素材">
        <div className={styles.pickerHeader}><div><h3>选择参考素材</h3><p className={styles.hint}>最多 4 张 · 已选择 {count} 张</p></div>
          <button type="button" aria-label="关闭素材选择" className={shared.icon} onClick={() => picker.current?.close()}><X size={18}/></button></div>
        <div className={styles.sourceTabs} role="group" aria-label="素材来源">
          <button type="button" aria-pressed={source === "private"} onClick={() => setSource("private")}>我的照片</button>
          <button type="button" aria-pressed={source === "store"} onClick={() => setSource("store")}>门店提供</button></div>
        {source === "private" ? <><div className={styles.photoGrid}>
          <label className={styles.upload}><Plus size={22}/><span>{uploading ? "正在上传…" : "上传照片"}</span>
            <input type="file" multiple accept="image/jpeg,image/png,image/webp" aria-label="上传出片参考照片"
              onChange={event => {const files = Array.from(event.target.files || []); event.target.value = ""; void upload(files);}}/></label>
          {personal.map(photo => <PhotoOption key={photo.id} photo={photo} selected={selectedCustomer.includes(photo.id)}
            disabled={count >= photoLimit && !selectedCustomer.includes(photo.id)} onClick={() => toggle(photo.id,true)}/>)}
        </div><p className={styles.hint}>JPG、PNG 或 WebP，单张最多 25 MiB。</p></> :
          photos.length > 0 ? <div className={styles.photoGrid}>{photos.map(photo => <PhotoOption key={photo.id} photo={photo}
            label={A2_PHOTO_ROLE_LABELS[photo.role]} selected={selectedMerchant.includes(photo.id)}
            disabled={count >= photoLimit && !selectedMerchant.includes(photo.id)} onClick={() => toggle(photo.id,false)}/>)}</div> :
          <p className={styles.hint}>门店尚未提供参考照片。可以直接生成，也可以上传自己的照片。</p>}
        {message && <p role="status" className={styles.hint}>{message}</p>}
        <div className={styles.pickerFooter}><button type="button" className={shared.primary} onClick={() => picker.current?.close()}>完成选择</button></div>
      </dialog>
    </section>
    <div className={styles.settings}>
      <details className={styles.template}><summary>片尾设置</summary>
      <label className={shared.check}><input type="checkbox" checked={shopName} onChange={e => {setShopName(e.target.checked); setTemplateId("");}}/>
        片尾显示店名「{merchantName}」</label>
      {logos.length > 0 && <label className={shared.field}>片尾门店标识<select value={logo} onChange={e => setLogo(e.target.value)}>
        <option value="">不添加标识</option>{logos.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}
      </select></label>}
      </details>
      <details className={styles.template}><summary>我的创作母版</summary>
        <p className={styles.hint}>母版只保存拍摄方向、想法和片尾店名设置。套用时保留当前选图和标识{scope === "customer" ? "，换设备后不会自动恢复。" : "。"}</p>
        {templatesLoading && <p className={styles.hint} role="status">正在读取创作母版…</p>}
        {templateError && <p className={styles.hint} role="alert">{templateError} <button type="button" className={shared.button} onClick={() => {
          setTemplateLoadedFor(""); setTemplateError(""); setTemplateAttempt(value => value + 1);
        }}>重新读取</button></p>}
        {templates.length > 0 && <div className={shared.line}><label className={shared.fieldSmall}>套用创作母版
          <select value={templateId} onChange={e => applyTemplate(e.target.value)}><option value="">当前设置</option>
            {templates.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}</select></label>
          {templateId && <button type="button" className={shared.icon} aria-label="删除选中的创作母版" disabled={savingTemplate}
            onClick={() => void removeTemplate()}><Trash2 size={15}/></button>}</div>}
        {naming ? <div className={styles.saveTemplate}><label className={shared.fieldSmall}>新母版名称
          <input value={templateName} maxLength={50} onChange={e => setTemplateName(e.target.value)} /></label>
          <button type="button" className={shared.button} onClick={() => void saveTemplate()} disabled={!templateName.trim() || savingTemplate || templatesLoading || !!templateError}>{savingTemplate ? "保存中…" : "保存母版"}</button>
          <button type="button" className={shared.button} onClick={() => setNaming(false)}>取消</button></div> :
          <button type="button" className={shared.button} disabled={templatesLoading || !!templateError || savingTemplate} onClick={() => setNaming(true)}><BookmarkPlus size={15}/>将当前设置存为母版</button>}
      </details>
    </div>
    {message && <p role="status" className={shared.notice}>{message}</p>}
    </div>
    <aside className={styles.previewPanel} data-text-only={!preview} aria-label={preview ? "参考画面预览" : "创作摘要"}>
      <div className={styles.sectionHeading}><h3><Frame size={17}/>{preview ? "参考画面" : "创作摘要"}</h3><span>9:16 · 12 秒</span></div>
      <div className={styles.previewStage}>
        {preview ? <div className={styles.previewImage}><Image unoptimized src={preview.photo.url} width={320} height={570} alt={preview.photo.name}/>
          <div className={styles.previewCaption}><small>{A2_PHOTO_ROLE_LABELS[preview.role]}</small><strong>{preview.photo.name}</strong></div></div> :
          <div className={styles.previewSummary}>
            <Sparkles size={28} aria-hidden="true"/>
            <strong>{style !== "自由发挥" ? style : brief.trim() ? "按想法创作" : "AI 自由发挥"}</strong>
            <p>{brief.trim() || "AI 将为「" + merchantName + "」设计镜头。"}</p>
            <small>无参考图，生成画面可能与实际门店不同。</small>
          </div>}
      </div>
      {selected.length > 1 && <div className={styles.previewRail}>{selected.map(({photo}) =>
        <button key={photo.id} type="button" aria-label={"预览参考图：" + photo.name} aria-pressed={preview?.photo.id === photo.id} onClick={() => setPreviewId(photo.id)}>
          <Image unoptimized width={45} height={45} src={photo.url} alt=""/></button>)}</div>}
    </aside>
    <div ref={submitPanel} className={styles.submit} data-error={!!submitError}>
      {submitError && <p className={shared.error + " w-full"} role="alert">{submitError}</p>}
      <p className={styles.cloudNotice}>{count ? "店名、创作要求和所选参考照片将发送至阿里云百炼。" : "门店资料和想法将发往阿里云百炼，无需参考照片。"}</p>
      <div className={shared.line}>
        <button type="button" className={shared.button} disabled={disabled} onClick={() => submit("review")}><FilePenLine size={16}/>先看分镜</button>
        <button type="button" className={shared.primary} disabled={disabled} onClick={() => submit("auto")}><Clapperboard size={17}/>直接生成短片</button>
      </div>
    </div>
  </fieldset>;
}
