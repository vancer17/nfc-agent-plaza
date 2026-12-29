/** B1 店主授权与笔记草案。会话开关控制是否允许整理，真正的保存结果只采信笔记服务回执。 */
"use client";

import { useEffect, useState, type ReactElement, type ReactNode } from "react";
import type { z } from "zod";
import { NotebookPen } from "lucide-react";
import type { NoteCaptureState } from "@/domain/b1/history";
import { noteProposalSchema, type NoteProposal, type proposalDecisionSchema } from "@/domain/b1/operating-note";
import { diagnosisEndpoint } from "./diagnosis-scope";
import css from "./write-card.module.css";

/** 一份来源已经由服务端核验的提案，始终在提交时用当前会话重新鉴权。 */
interface ProposalProps {
  shopId: string;
  sessionId: string;
  proposal: NoteProposal;
}

/** 展示新建或更正差异，确认失败只重试该提案，不会再次发起经营诊断。 */
export function OperatingNoteCard({ shopId, sessionId, proposal }: ProposalProps): ReactElement {
  const [receipt, setReceipt] = useState<NoteProposal>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const current = proposal.status === "pending" && receipt ? receipt : proposal;
  const [elapsed, setElapsed] = useState(false);
  useEffect(
    /** 过期后撤下按钮，服务端仍以自己的时钟复核。 */
    (): void | (() => void) => {
      if (current.status !== "pending") return;
      const timer = window.setTimeout(
        /** 标记已过截止时间。 */
        (): void => setElapsed(true), Math.max(0, Date.parse(current.expiresAt) - Date.now()),
      );
      /** 离开本轮或收到决定后停止计时。 */
      return (): void => window.clearTimeout(timer);
    }, [current.status, current.expiresAt],
  );

  /** 提交店主对该版本的决定，拒收其他提案的迟到响应。 */
  async function decide(decision: z.infer<typeof proposalDecisionSchema>["decision"]): Promise<void> {
    if (busy || elapsed || current.status !== "pending") return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(diagnosisEndpoint(shopId) + "/notes", {
        method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(30000),
        body: JSON.stringify({ sessionId, proposalId: proposal.id, digest: proposal.digest, decision }),
      });
      const body: { proposal?: unknown; error?: string } = await response.json();
      const result = noteProposalSchema.safeParse(body.proposal);
      if (response.ok && result.success && result.data.id === proposal.id && result.data.digest === proposal.digest &&
          result.data.status !== "pending") {
        setReceipt(result.data);
      } else {
        setError(body.error || "未收到有效的笔记回执，请重试。");
      }
    } catch {
      setError("未能核实操作结果，请重试或刷新会话。");
    } finally {
      setBusy(false);
    }
  }
  const { target, saved } = current;
  return <section className={css.card} aria-label="经营笔记草案">
    <h4><NotebookPen size={16} aria-hidden/>{target ? "更正门店笔记" : "新增门店笔记"}</h4>
    <p className={css.sub}>店主原话</p>
    <blockquote>{current.source}</blockquote>
    {target && <><p className={css.sub}>原笔记 · 版本 {target.revision}</p>
      <strong>{target.title}</strong><p>{target.body}</p></>}
    <p className={css.sub}>{target ? "更正后" : "拟保存内容"}</p>
    <strong>{current.title}</strong><p>{current.body}</p>
    {current.status === "confirmed" ? <p role="status" className={css.success}>
      已保存到本店笔记{saved && " · 版本 " + saved.revision}
    </p> : current.status === "cancelled" ? <p role="status">草案已取消，未保存</p>
      : current.status === "superseded" ? <p role="status">笔记已有新版本，未覆盖原记录。</p>
      : current.status === "expired" || elapsed ? <p role="status">这份草案已过期。</p>
      : <>
        {error && <p role="alert" className={css.warning}>{error}</p>}
        <div className={css.actions}>
          <button type="button" disabled={busy} onClick={
            /** 拒绝只撤销这份待确认草案。 */
            (): void => void decide("reject")
          }>拒绝保存</button>
          <button type="button" className={css.primary} disabled={busy} onClick={
            /** 只按原始摘要确认，不能提交改写的内容。 */
            (): void => void decide("confirm")
          }>{busy ? "正在处理…" : "确认保存"}</button>
        </div>
      </>}
  </section>;
}

/** 资料空间与授权原话编辑框共用当前会话的整理状态。 */
interface CaptureProps {
  endpoint: string;
  sessionId: string;
  children?: ReactNode;
  onDisabled?: () => void;
  onSettled?: () => void;
}

/** 只在用户打开相关界面时读取会话设置，任务结束后刷新经营笔记目录。 */
export function CaptureSetting({ endpoint, sessionId, children, onDisabled, onSettled }: CaptureProps): ReactElement {
  const [state, setState] = useState<NoteCaptureState>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const url = endpoint + "/notes";
  useEffect(
    /** 开关写入期间中止旧查询，防止迟到的读取覆盖新授权。 */
    (): void | (() => void) => {
      if (busy) return;
      const controller = new AbortController();
      /** 只有业务状态为运行中才轮询，提示文字不参与判断。 */
      async function read(): Promise<void> {
        try {
          const response = await fetch(url + "?" + new URLSearchParams({ sessionId }), {
            cache: "no-store", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]),
          });
          if (!response.ok) throw new Error();
          const body: NoteCaptureState = await response.json();
          if (controller.signal.aborted) return;
          setState(body);
          setError("");
          if (body.captureStatus === "running") {
            timer = window.setTimeout(
              /** 当前请求完成后才安排下一次读取。 */
              (): void => void read(), 5000,
            );
            running = true;
          } else if (running) onSettled?.();
        } catch {
          if (!controller.signal.aborted) setError("未能读取自动整理设置。");
        }
      }
      let timer: number | undefined, running = false;
      void read();
      /** 切换会话时撤销旧状态请求和后续轮询。 */
      return (): void => { controller.abort(); window.clearTimeout(timer); };
    }, [busy, revision, sessionId, url, onSettled],
  );

  /** 明确设置当前会话的授权值，服务端关闭成功后同步清空未发送的授权原话。 */
  async function toggle(): Promise<void> {
    if (busy || typeof state?.autoCapture !== "boolean") return;
    setBusy(true);
    setError("");
    try {
      const response = await fetch(url, {
        method: "PUT", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ sessionId, autoCapture: !state.autoCapture }),
      });
      const body: NoteCaptureState = await response.json();
      if (!response.ok || typeof body.autoCapture !== "boolean") throw new Error();
      setState(body);
      if (!body.autoCapture) onDisabled?.();
    } catch {
      setError("未能核实整理授权，请重试。");
    } finally {
      setBusy(false);
    }
  }
  return <>
    {typeof state?.autoCapture === "boolean" ? <label className={css.check}>
      <input type="checkbox" checked={state.autoCapture} disabled={busy} onChange={
        /** 只有经营者主动操作才改变会话设置。 */
        (): void => void toggle()
      }/>允许自动整理本会话中逐轮授权的原话
    </label> : children && !error && <p role="status">{state ? "当前会话不支持自动整理。" : "正在读取会话设置…"}</p>}
    {state?.captureNotice && <p className={css.sub} role="status">{state.captureNotice}</p>}
    {error && <p role="alert" className={css.warning}>{error} <button type="button" onClick={
      /** 读取服务端最新设置，不重复写入。 */
      (): void => setRevision(revision + 1)
    }>重新读取</button></p>}
    {state?.autoCapture && !busy && !error && children}
  </>;
}
