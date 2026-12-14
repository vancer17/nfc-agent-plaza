/** 独立单表问数，使用原 AVA 分析服务。已执行的查询与结果可在本店历史中重新打开。 */
"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";
import type { B1Period } from "@/domain/b1/evidence";
import type { HistoryDetail } from "@/domain/b1/history";
import type { WorkbookReport } from "@/domain/b1/workbook";
import styles from "./workbook.module.css";

interface Props {
  shopId: string;
  period: B1Period;
  asOf: string;
  onSaved: (session: HistoryDetail) => void;
}

function submissionId() {
  // 门店局域网亦可通过 HTTP 打开，getRandomValues 在该场景可用。
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, "0")).join("");
  return [hex.slice(0,8),hex.slice(8,12),hex.slice(12,16),hex.slice(16,20),hex.slice(20)].join("-");
}

export function WorkbookResult({ fileName, report }: {fileName: string; report: WorkbookReport}) {
  return <section aria-label="报表分析结果" className={styles.result}>
    <h3>查询结果</h3>
    {report.summary && <p className={styles.interpretation}>{report.summary}</p>}
    <p>{fileName} · 读取 {report.inputRows} 行 · 仅使用这张表{report.partial ? " · 当前显示部分结果" : ""}</p>
    {report.rows.length ? <div className={styles.scroll}><table>
      <thead><tr>{report.columns.map((col, i) => <th scope="col" key={i}>{col}</th>)}</tr></thead>
      <tbody>{report.rows.map((row, i) => <tr key={i}>{row.map((value, j) => <td key={j}>{value == null ? "—" : String(value)}</td>)}</tr>)}</tbody>
    </table></div> : <p>没有与问题匹配的记录。</p>}
    {report.query && <details><summary>查看实际查询</summary><pre>{report.query}</pre></details>}
  </section>;
}

export function WorkbookAnalysis({ shopId, period, asOf, onSaved }: Props) {
  const [file, setFile] = useState<File | null>(null);
  const [question, setQuestion] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const active = useRef<AbortController | null>(null);
  const submission = useRef("");
  useEffect(() => () => active.current?.abort(), []);

  async function analyze(event: FormEvent) {
    event.preventDefault();
    if (!file || !question.trim() || active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setBusy(true); setError("");
    try {
      const form = new FormData();
      submission.current ||= submissionId();
      form.set("history", "1"); form.set("requestId", submission.current);
      form.set("period", period); form.set("asOf", asOf);
      form.set("file", file); form.set("question", question.trim());
      const response = await fetch("/api/merchant/shops/" + encodeURIComponent(shopId) + "/diagnosis/workbook", {
        method:"POST", body:form, signal:controller.signal,
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || "暂时无法分析这张表。");
      if (!data.session?.id || !data.session.workbook) throw new Error("未能取得已保存的结果，请重试。");
      if (!controller.signal.aborted) onSaved(data.session);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "请检查连接后重试。");
    } finally {
      active.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  return <form onSubmit={analyze} className={styles.form} aria-label="仅分析这张表">
    <label>经营汇总表<input type="file" accept=".csv,.xlsx" disabled={busy} required
      onChange={e => {setFile(e.target.files?.[0] ?? null); submission.current=""; setError("");}}/></label>
    <small>支持 1 MB 以内的 UTF-8 CSV 或 Excel 首张工作表。查询只使用这张表。</small>
    <label>想从这张表里了解什么？<textarea rows={3} required maxLength={500} disabled={busy} value={question}
      placeholder="例如，哪个收款渠道的退款金额最高？"
      onChange={e => {setQuestion(e.target.value); submission.current=""; setError("");}}/></label>
    <small>发送后，文件名、问题和查询结果会作为一条独立记录保存到本店会话。原始工作表仅用于本次分析。</small>
    {error && <p role="alert" className={styles.error}>{error}</p>}
    <button className="b-button-primary" disabled={busy || !file || !question.trim()}>{busy ? "正在查询工作表…" : "开始报表分析"}</button>
  </form>;
}
