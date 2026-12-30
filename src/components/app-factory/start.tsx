/** AI 应用工厂首页。上传仅用于识别，用户核对并确认后才创建本店草稿。 */
import { createAnonymousId } from "@/lib/anonymous-id";
import Image from "next/image";
import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type ReactElement } from "react";
import { ArrowUp, ArrowUpRight, Camera, FileText, LoaderCircle, Sheet, Sparkles, X } from "lucide-react";
import { factorySpecSchema, factoryPromptLimit, factoryUploadLimit, templates, type FactoryApp, type FactoryField, type FactoryKind, type FactorySpec } from "@/domain/app-factory/model";
import { FactoryIcon, SampleArt } from "./artwork";
import { submitPrompt, type FactoryClient } from "./input";
import s from "./workspace.module.css";

/** 样例直接复用结构，不把演示入口当作真实识别结果。 */
const samples: {kind: FactoryKind; title: string; caption: string; prompt: string}[] = [
  /** 收衣样张与可发布的内部工单。 */
  { kind:"laundry", title:"拍单据做工单", caption:"洗衣登记 · 取件进度", prompt:"用收衣单示例搭建一个登记和查进度的应用。" },
  /** 寄养样表。 */
  { kind:"pet", title:"从表格建档案", caption:"宠物寄养 · 每日照护", prompt:"用寄养表示例搭建入住管理应用。" },
  /** 一句话需求。 */
  { kind:"book", title:"一句话做预约", caption:"理发预约 · 确认到店", prompt:"做个理发预约应用，能登记、确认和取消预约。" },
];

/** 核对时仅展示经营者能理解的字段种类。 */
const kinds: Record<FactoryField["type"], string> = {
  /** 短文本。 */ text:"文本",
  /** 金额或件数。 */ number:"数字",
  /** 年月日。 */ date:"日期",
  /** 备注类信息。 */ multiline:"多行",
  /** 互斥进度。 */ status:"单选",
};

/** 审阅阶段保留来源，便于返回编辑需求或对照照片。 */
type Draft = { spec: FactorySpec; prompt: string; source: string; photo?: string; sample?: boolean };

/** 识别阶段的门店请求与创建后的草稿入口。 */
type StartProps = { api: FactoryClient; open: (app: FactoryApp) => void; busy: boolean; setBusy: (value: boolean) => void };

/** 为图片提供本地预览，选择和移除附件都不自动发起识别。 */
export function Start({ api, open, busy, setBusy }: StartProps): ReactElement {
  const imageInput = useRef<HTMLInputElement>(null);
  const sheetInput = useRef<HTMLInputElement>(null);
  const [prompt, setPrompt] = useState("");
  const [file, setFile] = useState<File>();
  const [photo, setPhoto] = useState<string>();
  const [draft, setDraft] = useState<Draft>();
  const [error, setError] = useState("");
  const mounted = useRef(true);
  const submission = useRef<{ content: string; id: string } | null>(null);

  useEffect(/** 页面切店后旧请求不得再打开生成的草稿。 */ () => {
    mounted.current = true;
    return /** 标记上次请求已离开。 */ (): void => { mounted.current = false; };
  }, []);

  useEffect(/** 缩略图与原图使用同一个本地临时地址。 */ () => {
    if (!photo) return;
    return /** 替换后释放浏览器持有的图片资源。 */ (): void => URL.revokeObjectURL(photo);
  }, [photo]);

  /** 清空当前来源后仍保留文字需求。 */
  function clearFile(): void { setFile(undefined); setPhoto(undefined); setError(""); }

  /** 提前拦截不支持的格式和大小。最终文件解码、校验由服务端负责。 */
  function selectFile(event: ChangeEvent<HTMLInputElement>): void {
    const selected = event.currentTarget.files?.[0];
    if (!selected) return;
    event.currentTarget.value = "";
    clearFile();
    const image = event.currentTarget === imageInput.current;
    if (!(image ? /\.(jpe?g|png|webp)$/i : /\.xlsx$/i).test(selected.name)) {
      setError(image ? "请选择 JPEG、PNG 或 WebP 图片。" : "请选择 .xlsx 工作簿。");
      return;
    }
    if (!selected.size || selected.size > factoryUploadLimit) {
      setError("请选择非空且不超过 " + (factoryUploadLimit / 1024 / 1024) + " MiB 的文件。");
      return;
    }
    setFile(selected);
    if (image) setPhoto(URL.createObjectURL(selected));
  }

  /** 向已配置的工厂模型提交用户明确选择的需求和附件。 */
  async function recognize(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (busy) return;
    if (!prompt.trim() && !file) { setError("请描述门店需求，或先选择一份单据或表格。"); return; }
    setBusy(true);
    setError("");
    const request = prompt.trim() || "照这份" + (photo ? "单据" : "表格") + "搭建一个登记和查进度的应用。";
    try {
      const spec = await api.plan(request, file);
      if (mounted.current) setDraft({ spec, prompt:request, source:file?.name ?? request, photo });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "识别未完成，请调整需求后重试。");
    } finally { setBusy(false); }
  }

  /** 生成前只提交核对后的字段和需求，不重复上传原件。 */
  async function create(spec: FactorySpec): Promise<void> {
    if (busy || !draft) return;
    setError("");
    setBusy(true);
    try {
      // 接收回执前断线时以原请求重试，核对内容发生变化才分配新的请求号。
      const content = JSON.stringify([spec, draft.prompt]);
      if (submission.current?.content !== content) submission.current = { content, id: createAnonymousId() };
      const app = await api.create(spec, draft.prompt, submission.current.id);
      if (mounted.current) open(app);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "未能确认创建结果，请先到应用管理查看。");
    } finally { setBusy(false); }
  }

  if (draft) return <Review draft={draft} create={create} error={error} busy={busy}
    back={/** 未确认前允许更换单据。 */ (): void => { setError(""); setDraft(undefined); }} />;

  return <div className={s.scroll}><div className={s.home}><div className={s.homein}>
    <div className={s.intro}>
      <FactoryIcon />
      <h1>今天想做个什么应用？</h1>
      <p>拍张单据、导入表格，或直接说说门店的需求</p>
    </div>
    <form className={s.compose} onSubmit={recognize}>
      <input ref={imageInput} hidden type="file" accept="image/jpeg,image/png,image/webp" aria-label="选择单据照片" onChange={selectFile} />
      <input ref={sheetInput} hidden type="file" accept=".xlsx" aria-label="选择表格" onChange={selectFile} />
      {file && <div className={s.col}>
        <div className={s.row}>
          {photo ? <Image src={photo} width={96} height={66} alt="所选单据" className={s.file} unoptimized /> : <Sheet size={24} />}
          <strong className={s.grow}>{file.name}</strong>
          <button className={s.icon} type="button" disabled={busy} aria-label="移除附件" onClick={clearFile}><X size={17} /></button>
        </div>
        <p className={s.tip}>{photo ? "确认后将照片发送到配置的视觉模型。请使用空白单据或先遮住姓名、电话等个人信息。" :
          "确认后只提取表头和字段类型供模型识别，不导入业务记录。请勿在表头包含个人信息。"}</p>
      </div>}
      <textarea rows={2} maxLength={factoryPromptLimit} aria-label="描述门店应用需求" placeholder="例如，做个收衣登记应用，能查每件衣服洗到哪一步…"
        disabled={busy} value={prompt} onKeyDown={submitPrompt}
        onChange={/** 输入仅存在于本页。 */ (event): void => setPrompt(event.target.value)} />
      <div className={s.spread}>
        <div className={s.row}>
          <button type="button" disabled={busy} className={s.out}
            onClick={/** 使用系统相机或文件选择器。 */ (): void => imageInput.current?.click()}><Camera size={16} />拍单据</button>
          <button type="button" disabled={busy} className={s.out}
            onClick={/** 工作簿只解析结构。 */ (): void => sheetInput.current?.click()}><Sheet size={16} />导表格</button>
        </div>
        <button className={s.primary} disabled={busy} type="submit">{busy ? "识别中…" : "开始搭建"}
          {busy ? <LoaderCircle size={16} className={s.spin} /> : <ArrowUp size={16} />}</button>
      </div>
    </form>
    {error && <p role="alert" className={s.alert}>{error}</p>}
    <h2 className={s.sampleTitle}>用示例试一试</h2>
    <div className={s.samples}>{samples.map(/** 开始核对内置样例，无需上传商户资料。 */ (sample): ReactElement =>
      <button key={sample.kind} className={s.sample} type="button" disabled={busy}
        onClick={/** 样例使用预设结构，用户需求和附件仍可返回继续填写。 */ (): void => {
          setError("");
          setDraft({ spec:templates[sample.kind], prompt:sample.prompt, sample:true, source:sample.title,
            photo:sample.kind === "laundry" ? "/app-factory/laundry.jpg" : undefined });
        }}>
        <SampleArt kind={sample.kind} />
        <span className={s.cap}><span className={s.row}><strong>{sample.title}</strong><ArrowUpRight size={15} /></span>
          <span className={s.tiny}>{sample.caption}</span></span>
      </button>)}</div>
  </div></div></div>;
}

/** 核对页只操作待提交结构。 */
type ReviewProps = {
  draft: Draft; create: (spec: FactorySpec) => Promise<void>; busy: boolean; error: string; back: () => void;
};

/** 经营者可以纠正应用名、列名、进度选项，保留必填字段，去掉不需要的选填列。 */
function Review({ draft, create, busy, error, back }: ReviewProps): ReactElement {
  const [expand, setExpand] = useState(false);
  const [issue, setIssue] = useState("");
  const [skip, setSkip] = useState<string[]>([]);
  const {spec, photo} = draft;

  /** 仅使用当前表单上选中的字段，调用领域契约校验后再创建。 */
  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const fields: FactoryField[] = [];
    for (const field of spec.fields) {
      if (!skip.includes(field.key)) fields.push({ ...field, label:String(data.get("label_" + field.key) ?? "") });
    }
    const result = factorySpecSchema.safeParse({ ...spec, fields, title:data.get("title"), statuses:data.getAll("status") });
    if (!result.success) { setIssue("请核对应用名称、字段名和进度选项，避免留空或重复。"); return; }
    setIssue("");
    await create(result.data);
  }

  return <div className={s.scroll}><div className={s.inner}>
    <div className={s.spread}><h2>核对应用内容</h2><span className={s.stamp}>{draft.sample ? "内置示例" : "识别结果"}</span></div>
    <form className={s.panel + " " + s.col} onSubmit={submit}>
      <div className={s.row}>
        {photo ? <Image src={photo} alt="单据缩略图" unoptimized className={s.file} width={104} height={76} />
          : <span className={s.letters}><FileText size={22} /></span>}
        <div className={s.grow}><h3>{draft.source}</h3><p className={s.tiny}>已选 {spec.fields.length - skip.length} 个字段，试用时只写入示例数据</p></div>
        {photo && <button type="button" className={s.link} onClick={/** 原图仅供本地核对。 */ (): void => setExpand(!expand)}>
          {expand ? "收起" : "看原图"}</button>}
      </div>
      {photo && expand && <Image src={photo} alt="单据原图" width={650} height={330} unoptimized className={s.original} />}
      <label className={s.field}>应用名称<input defaultValue={spec.title} name="title" required maxLength={32} disabled={busy} /></label>
      <div className={s.spread}><h3>登记字段</h3><span className={s.tiny}>必填字段已锁定，可修改名称</span></div>
      <div className={s.fields}>{spec.fields.map(/** 稳定键与展示标签分离，取消选择不会删除原输入。 */ (field): ReactElement =>
        <div key={field.key} className={s.check}>
          <input type="checkbox" aria-label={"保留" + field.label} checked={!skip.includes(field.key)} disabled={busy || field.required}
            onChange={/** 从待提交结构移除或恢复可选列。 */ (event): void => setSkip(event.target.checked
              ? skip.filter(/** 去掉刚刚恢复的列。 */ (key): boolean => key !== field.key) : [...skip, field.key])} />
          <input type="text" aria-label={field.label + "字段名"} name={"label_" + field.key} defaultValue={field.label}
            maxLength={24} required disabled={busy || skip.includes(field.key)} />
          <span className={s.tiny}>{kinds[field.type]}{field.internal && " · 仅店内"}</span>
        </div>)}</div>
      <h3>进度选项 · 单选</h3>
      <div className={s.statuses}>{spec.statuses.map(/** 初次生成前允许修正识别出的进度名称。 */ (label, index): ReactElement =>
        <label key={label} className={s.field}><input aria-label={"进度选项 " + (index + 1)} name="status"
          defaultValue={label} maxLength={16} required disabled={busy} /></label>)}</div>
      <p className={s.tip}>{spec.kind === "laundry" ? "将生成登记、列表和详情页。发布后仅本店经营者本人可以使用。" :
        "本场景只开放试用和对话修改，暂不支持发布。"}</p>
      {(issue || error) && <p className={s.alert} role="alert">{issue || error}</p>}
      <div className={s.actions}>
        <button className={s.out} type="button" disabled={busy} onClick={back}>返回</button>
        <button className={s.primary} type="submit" disabled={busy}><Sparkles size={16} />{busy ? "正在生成…" : "生成应用"}</button>
      </div>
    </form>
  </div></div>;
}
