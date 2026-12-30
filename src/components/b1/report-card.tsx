/** B1 正式报告只依赖该轮完成事件或历史回执。单独补齐归档缺件，不重跑问题和统计。 */
"use client";

import { useContext, useEffect, useRef, useState, type ReactElement } from "react";
import { Download, ExternalLink, FileChartColumn, FileImage, FileSpreadsheet, FileText, Presentation, X } from "lucide-react";
import { reportDownloads, reportSchema, type ChatReport, type ChatSource } from "@/domain/b1/chat";
import { ReportPreviewContext } from "./detail-pane";
import { diagnosisEndpoint } from "./diagnosis-scope";
import { mediaEndpoint } from "./turn-media";
import styles from "./report-card.module.css";

/** 已获授权的单店报告按会话与业务轮次定位，同名新版本不改变旧下载入口。 */
interface ReportProps {
  report: ChatReport;
  answer?: string;
  shopId: string;
  sessionId: string;
  turnId: string;
}

/** 预览和导出仅使用实际可用格式。缺件也保留报告卡，以便首次生成失败后恢复。 */
export function ReportCard({ shopId, sessionId, turnId, report: initial, answer }: ReportProps): ReactElement | null {
  const endpoint = diagnosisEndpoint(shopId) + "/chat/report";
  const base = endpoint + "?" + new URLSearchParams({ sessionId, turnId });
  const openPreview = useContext(ReportPreviewContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  const [downloads, setDownloads] = useState(false);
  const [repaired, setRepaired] = useState<ChatReport>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const report = repaired ?? initial;
  const missing = report.missing ?? [];
  const html = report.html && !missing.includes("html");
  const excel = report.excel && !missing.includes("xlsx");
  useEffect(
    /** 没有工作台侧栏时由原生模态框提供相同的只读预览。 */
    (): void => { if (open && dialog.current && !dialog.current.open) dialog.current.showModal(); }, [open],
  );

  /** 只向本轮提交补件请求，失败时保留既有的可用格式与原始答案。 */
  async function repair(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(endpoint + "/repair", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, turnId }), signal: AbortSignal.timeout(60000),
      });
      const body: { report?: unknown; error?: string } = await response.json();
      const result = reportSchema.safeParse(body.report);
      if (!response.ok || !result.success || (!result.data.html && !result.data.excel && !result.data.missing?.length)) {
        setError(body.error || "未能确认补件结果，请重试。");
        return;
      }
      setRepaired(result.data);
    } catch {
      setError("未能确认补件结果，请重试。");
    } finally {
      setBusy(false);
    }
  }
  if (!html && !excel && !missing.length) return null;
  const fileName = report.fileName || report.title;
  const label = <><span className={styles.fileIcon}>{html || !excel ? <FileChartColumn size={20}/> : <FileSpreadsheet size={20}/>}</span>
    <span className={styles.fileLabel}><strong title={fileName}>{fileName}</strong>
      <small>{html ? "HTML · 图文报告" : excel ? "XLSX · 经营明细" : "报告待补齐"}{report.version && " · 版本 " + report.version}</small>
    </span></>;
  return <section className={styles.card} aria-label="本轮经营报告">
    {html ? <button type="button" className={styles.primary} aria-label={"查看图文报告：" + fileName} onClick={
      /** 保留侧栏预览能力，仅向预览页提供已归档格式。 */
      (): void => openPreview ? openPreview({ title: report.title, url: base, excel }) : setOpen(true)
    }>{label}</button> : excel ? <a className={styles.primary} href={base + "&format=xlsx"} download
      aria-label={"下载 " + fileName}>{label}</a>
      : <div className={styles.primary}>{label}</div>}
    {(html || excel) && <button type="button" className={styles.exportButton} aria-label="报告下载选项"
      title="下载报告" aria-expanded={downloads} onClick={
        /** 展开当前报告的可用格式。 */
        (): void => setDownloads(!downloads)
      }><Download size={16} aria-hidden/></button>}
    {report.summary && report.summary.trim() !== answer?.trim() && <details className={styles.summary}>
      <summary>查看报告摘要</summary><p>{report.summary}</p>
    </details>}
    {downloads && <div className={styles.exports}>{reportDownloads(report).map(
      /** 只呈现当前存档可导出的格式，预览链接仍按本轮编号单独构造。 */
      ({ format, name }: { format: string; name: string }): ReactElement =>
        <a key={format} href={base + "&format=" + format} download>下载 {name}</a>,
    )}</div>}
    {missing.length ? <div className={styles.missing}>
      <span>{missing.map(
        /** HTML 同时是 Word 和 PDF 的生成依据。 */
        (format: "html" | "xlsx"): string => format === "html" ? "图文报告" : "Excel 明细",
      ).join("、")}尚未归档。</span>
      <button type="button" className={styles.retry} disabled={busy} onClick={
        /** 用户主动重试本轮缺少的产物。 */
        (): void => void repair()
      }>{busy ? "正在补齐…" : "补齐缺失文件"}</button>
      {error && <p role="alert">{error}</p>}
    </div> : repaired && <p role="status" className={styles.summary}>报告文件已补齐。</p>}
    {open && <dialog ref={dialog} className={styles.preview} aria-label="图文报告预览" onClose={
      /** 原生关闭或 Escape 后卸载预览。 */
      (): void => setOpen(false)
    }>
      <header><strong>{report.title}</strong>
        <a href={base + "&format=html"} target="_blank" rel="noreferrer" aria-label="在新页面查看"><ExternalLink size={17}/></a>
        <button type="button" autoFocus aria-label="关闭报告预览" onClick={
          /** 关闭当前模态预览。 */
          (): void => dialog.current?.close()
        }><X size={19}/></button></header>
      <iframe title={report.title} src={base + "&format=html"} sandbox="allow-scripts" referrerPolicy="no-referrer"/></dialog>}
  </section>;
}

/** 资料成果复用报告卡布局。预览和下载均按本轮不可变编号发起，服务端重新核验权限。 */
export function AnalysisCards({ shopId, sessionId, sources }: {
  shopId: string; sessionId: string; sources: readonly ChatSource[];
}): ReactElement {
  return <>{sources.map(
    /** 不根据模型描述生成链接，只有已登记的成果能成为卡片。 */
    (source: ChatSource): ReactElement | null => {
      if (!source.generated || !source.fileId || !source.fileName) return null;
      const base = mediaEndpoint(shopId) + "?" + new URLSearchParams({ sessionId, id: source.fileId });
      const Icon = /\.(xlsx|csv)$/i.test(source.fileName) ? FileSpreadsheet : /\.pptx$/i.test(source.fileName)
        ? Presentation : /\.(jpe?g|png)$/i.test(source.fileName) ? FileImage : FileText;
      return <article key={source.id} className={styles.card}>
        <a href={base + "&format=preview"} target="_blank" rel="noreferrer" className={styles.primary}>
          <span className={styles.fileIcon}><Icon size={20} aria-hidden/></span>
          <span className={styles.fileLabel}><strong title={source.fileName}>{source.fileName}</strong><small>预览 · 版本 {source.version}</small></span>
        </a>
        <a href={base + "&format=download"} download aria-label={"下载" + source.fileName} className={styles.exportButton}>
          <Download size={18} aria-hidden/>
        </a>
      </article>;
    },
  )}</>;
}
