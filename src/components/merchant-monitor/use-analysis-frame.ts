/** 视频墙和标定试算共用同帧分析订阅。当前帧只存在于可见页面中。 */
"use client";

import { useEffect, useState } from "react";
import type { AnalysisFrame, AnalysisInput } from "@/domain/monitor-analysis";

/** 只显示业务接口的错误信息，不把网络或解码异常原文放到页面。 */
export async function monitorJson<T>(response: Response, onLocked: () => void): Promise<T> {
  if (response.status === 401 || response.status === 403) onLocked();
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new Error(data?.error || "监控接口暂不可用。");
  }
  return response.json();
}

/** 连接超时、取消和帧解码失败使用统一的可恢复提示。 */
export function analysisMessage(error: unknown): string {
  return error instanceof Error && error.name === "Error" ? error.message : "连接中断，请检查网络与分析服务。";
}

/** 复用当前监控会话。切换机位后，已取消的响应不得锁定新会话。 */
export async function readAnalysisFrame(path: string, input: AnalysisInput, signal: AbortSignal,
  onLocked: () => void): Promise<AnalysisFrame> {
  const response = await fetch(path + "/analysis", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input),
    cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(12000)]),
  });
  signal.throwIfAborted();
  return monitorJson<AnalysisFrame>(response, onLocked);
}

type Cursor = Pick<AnalysisFrame, "session" | "sequence">;
type Reader = (signal: AbortSignal, after?: Cursor) => Promise<AnalysisFrame>;
type Result = { frame: AnalysisFrame | null; error: string; reset: boolean };
const empty: Result = { frame: null, error: "", reset: false };

/** 串行取帧，解码后整体替换图像和轨迹。read 应在机位或试算版本变化时才更换。 */
export function useAnalysisFrame(read: Reader, intervalMs = 320): Result {
  const [result, setResult] = useState<{ read: Reader; value: Result } | null>(null);
  useEffect(() => {
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>, stale: ReturnType<typeof setTimeout>;
    let cursor: Cursor | undefined, reset = false;

    /** 以服务端采集会话和帧序号去重。过期时间按本地接收间隔计算，无需两端时钟同步。 */
    async function sample(signal: AbortSignal): Promise<void> {
      if (signal.aborted) return;
      try {
        const next = await read(signal, cursor);
        if (signal.aborted) return;
        if (cursor?.session !== next.session || next.sequence > cursor.sequence) {
          const image = new Image();
          image.src = "data:image/jpeg;base64," + next.image;
          await image.decode();
          if (signal.aborted) return;
          if (cursor && cursor.session !== next.session) reset = true;
          cursor = { session: next.session, sequence: next.sequence };
          clearTimeout(stale);
          stale = setTimeout(() => {
            setResult({ read, value: { frame: null, error: "分析帧已过期，等待恢复。", reset } });
          }, 2500);
          setResult({ read, value: { frame: next, error: "", reset } });
        }
        timer = setTimeout(sample, intervalMs, signal);
      } catch (e) {
        if (signal.aborted) return;
        clearTimeout(stale);
        setResult({ read, value: { frame: null, error: analysisMessage(e), reset } });
        timer = setTimeout(sample, 3000, signal);
      }
    }

    /** 切到后台时中止网络读取，已进入解码阶段的旧帧也会被丢弃。 */
    function stop(): void {
      controller?.abort();
      controller = undefined;
      clearTimeout(timer);
      clearTimeout(stale);
    }

    /** 回到前台后立即请求新帧，延迟一个微任务以跳过严格模式的探测挂载。 */
    function start(): void {
      if (controller || document.hidden) return;
      controller = new AbortController();
      const { signal } = controller;
      queueMicrotask(() => void sample(signal));
    }

    /** 不让切回前台时短暂显示隐藏前的旧人数。 */
    function visibility(): void {
      if (document.hidden) {
        stop();
        setResult(null);
      } else start();
    }

    document.addEventListener("visibilitychange", visibility);
    start();
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      stop();
    };
  }, [read, intervalMs]);
  return result?.read === read ? result.value : empty;
}
