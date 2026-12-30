/** 平台原评仅由经营者导入。先核对本店及表格范围，导入与触发起草分别确认。 */
"use client";

import { useState, type ReactElement } from "react";
import { EditorDrawer } from "@/components/merchant-shell/editor-drawer";
import { REVIEW_PLATFORM_PRESETS } from "@/config/review-platforms";
import { b2PlatformSchema, type B2ImportRow, type B2ShopOption } from "@/domain/b2/schema";
import type { OriginalLink } from "@/lib/platform-review-link";
import { B2ApiError, b2Request } from "./api";
import styles from "./import-dialog.module.css";

const sources = REVIEW_PLATFORM_PRESETS.filter(entry => b2PlatformSchema.safeParse(entry.id).success);
const sample = "data:text/csv;charset=utf-8," + encodeURIComponent("\uFEFF平台,评价内容,评分,评价编号,评价日期,门店名称,平台门店ID,原评价链接\r\n");

interface Receipt { added: number; duplicates: number; feedbackId?: string; importId?: string }
interface Preview {
  count: number;
  skipped: number;
  preview: string[];
  digest: string;
  suspected?: number;
  suspectedPreview?: string[];
}
interface ImportProps {
  shop: B2ShopOption;
  onDismiss: () => void;
  onImported: (result: Receipt) => void;
}

/** 同一抽屉支持单条录入和表格预览。导入始终需要确认本次文件摘要。 */
export function B2ImportDialog({ shop, onDismiss, onImported }: ImportProps): ReactElement {
  const [batch, setBatch] = useState(false);
  const [platform, setPlatform] = useState<string>(sources[0].id);
  const [score, setScore] = useState("");
  const [share, setShare] = useState("");
  const [link, setLink] = useState<OriginalLink>();
  const [text, setText] = useState("");
  const [externalId, setExternalId] = useState("");
  const [branch, setBranch] = useState("");
  const [submitted, setSubmitted] = useState("");
  const [generate, setGenerate] = useState(false);
  const [file, setFile] = useState<File>();
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const url = "/api/b2/import?shop=" + encodeURIComponent(shop.id);
  const unverified = !!share.trim() && !link;
  const applyLabel = batch ? preview ? "确认导入" : "预览表格" :
    unverified ? "解析链接" : generate ? "保存并起草" : "保存评价";

  /** 预览中没有可导入项时只能更换文件或取消。 */
  async function apply(): Promise<void> {
    if (busy || (batch && preview?.count === 0)) return;
    setBusy(true);
    setError("");
    try {
      if (batch) {
        if (!file) throw new Error("请先选择评价表格。");
        const body = new FormData();
        body.set("file", file);
        if (preview) body.set("digest", preview.digest);
        const result = await b2Request<Receipt | Preview>(url, { method: "POST", body });
        if ("digest" in result) setPreview(result);
        else onImported({ added: result.added, duplicates: result.duplicates, importId: result.importId });
        return;
      }
      if (unverified) {
        const target = await b2Request<OriginalLink>(url, {
          method: "POST", body: JSON.stringify({ action: "resolve", share }),
        });
        setPlatform(target.platform);
        if (target.platform !== platform) setBranch("");
        setExternalId(target.platformReviewId ?? (target.platform === platform ? externalId : ""));
        setLink(target);
        return;
      }
      if (!text.trim()) throw new Error("请填写已发布的评价原文。");
      const row: B2ImportRow = {
        platform: b2PlatformSchema.parse(platform), score: score ? Number(score) : null, text,
        originalUrl: link?.originalUrl, platformReviewId: externalId.trim() || undefined,
        platformShopId: branch.trim() || undefined, submitted: submitted || undefined,
      };
      const result = await b2Request<Receipt>(url, { method: "POST", body: JSON.stringify({ action: "add", row }) });
      onImported(generate && result.added ? result : { added: result.added, duplicates: result.duplicates, importId: result.importId });
    } catch (failure) {
      if (batch && failure instanceof B2ApiError && failure.status === 409) setPreview(undefined);
      setError(failure instanceof Error ? failure.message : "添加失败，请稍后重试。");
    } finally { setBusy(false); }
  }

  return <EditorDrawer title="添加评价" onDismiss={onDismiss} locked={busy}
    onApply={batch && preview?.count === 0 ? undefined : /** 不允许确认空批次。 */ (): void => { void apply(); }}
    error={error} dirty={Boolean(text || share || file || branch || externalId)} applyLabel={busy ? "处理中…" : applyLabel}>
    <div className={styles.form}>
      <p className={styles.hint}>当前门店 · {shop.name}</p>
      <div className={styles.tabs}>
        {["单条添加", "表格导入"].map((name, i) => <button key={name} type="button" disabled={busy}
          aria-pressed={batch === Boolean(i)} onClick={() => {
            if (batch === Boolean(i)) return;
            setBatch(Boolean(i)); setError(""); setFile(undefined); setPreview(undefined);
          }}>{name}</button>)}
      </div>
      {batch ? <fieldset disabled={busy}>
        <label>评价表格<input type="file" accept=".csv,.xlsx" onChange={event => {
          setFile(event.target.files?.[0]); setPreview(undefined); setError("");
        }} /></label>
        <p className={styles.hint}>支持 1 MB 以内的 CSV 或 XLSX。首行需包含平台和评价内容，编号请用文本格式。</p>
        <a href={sample} download="平台评价导入模板.csv">下载空白表格</a>
        {preview && <section className={styles.preview} aria-label="导入预览">
          <strong>可导入 {preview.count} 条，已排除 {preview.skipped} 条</strong>
          {(preview.suspected ?? 0) > 0 && <div className={styles.warning}>
            <strong>其中 {preview.suspected} 条疑似重复，本次不导入，请核对</strong>
            {preview.suspectedPreview?.map(/** 疑似重复与待导入行分开呈现。 */ (value, index): ReactElement =>
              <p key={index}>{value}</p>)}
          </div>}
          <small>{preview.count ? "请确认以下评价均属于本店。导入后不会自动起草。" : "没有可导入的评价，请核对文件。"}</small>
          {preview.preview.map(/** 时间精度和门店归属取自服务端。 */ (value, index): ReactElement => <p key={index}>{value}</p>)}
        </section>}
      </fieldset> : <fieldset disabled={busy}>
        <label>原评价链接（选填）<textarea rows={2} placeholder="粘贴单条评价、笔记或视频分享链接"
          value={share} maxLength={8192} onChange={event => {
            if (link?.platformReviewId) setExternalId("");
            setShare(event.target.value); setLink(undefined); setError("");
          }} /></label>
        {link && <p className={styles.hint}>已识别{sources.find(item => item.id === link.platform)?.name} ·
          <a href={link.originalUrl} target="_blank" rel="noopener noreferrer">核对{link.label}</a></p>}
        <div className={styles.row}>
          <label>来源平台<select disabled={!!link} value={platform} onChange={event => {
            setPlatform(event.target.value); setExternalId(""); setBranch("");
          }}>{sources.map(entry => <option key={entry.id} value={entry.id}>{entry.name}</option>)}</select></label>
          <label>评分<select value={score} onChange={event => setScore(event.target.value)}>
            <option value="">无评分</option>
            {[5,4,3,2,1].map(stars => <option key={stars} value={stars}>{stars} 星</option>)}
          </select></label>
        </div>
        <label>评价原文<textarea rows={5} maxLength={4000} value={text} onChange={event => setText(event.target.value)}
          placeholder="请粘贴已发布的评价内容" /></label>
        <details>
          <summary>评价编号与日期（选填）</summary>
          <div className={styles.row}>
            <label>平台评价编号<input maxLength={160} readOnly={!!link?.platformReviewId} value={externalId}
              onChange={event => setExternalId(event.target.value)} /></label>
            <label>平台门店编号<input maxLength={160} value={branch} onChange={event => setBranch(event.target.value)} /></label>
            <label>评价日期<input type="date" value={submitted} onChange={event => setSubmitted(event.target.value)} /></label>
          </div>
        </details>
        <label className={styles.check}><input type="checkbox" checked={generate} onChange={event => setGenerate(event.target.checked)} />
          保存后为这条评价起草回复</label>
      </fieldset>}
    </div>
  </EditorDrawer>;
}
