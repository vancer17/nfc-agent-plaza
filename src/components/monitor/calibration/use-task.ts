/** 标定任务会话。定格、校验和授权只驻留前台，换号、撤权或离页后拒绝任何在途回执。 */
"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
  calibrationEventSchema, type CalibrationCommand, type CalibrationFrame, type CalibrationStatus,
  type Draft, type Job, type Preview,
} from "@/domain/calibration";
import type { Drawing } from "./drawing";

/** 地址仅用于定位。终端标记防止同一浏览器换号后提交旧任务。 */
export interface TaskTarget {
  shop: string;
  task: string;
  sessionId?: string;
}

/** 仅有当前服务端确认的草稿可以预检和提交。 */
type Action = "save" | "validate" | "submit" | "publish" | "overlay";
/** 编辑器持有的短时凭据，异步发布以授权订阅更新进度。 */
interface Access {
  status: CalibrationStatus | null;
  frame: CalibrationFrame | null;
  preview: Preview | null;
  offlineBase: string | undefined;
  busy: boolean;
  error: string;
  conflict: boolean;
  renew: () => void;
  invalidate: () => void;
  execute: (action: Action, drawing: Drawing, password?: string) => Promise<boolean>;
}

/** 任务生命周期由边缘返回，已写入未启用与等待首个有效秒是不同状态。 */
export function running(job: Job | null): boolean {
  return !!job && ["queued", "switching", "waiting"].includes(job.state);
}

/** 新机位核准后维护桥已释放，本任务只复核终态，禁止退回普通桥尝试取图。 */
export function reviewed(status: CalibrationStatus): boolean {
  return status.maintenance && (status.job?.state === "active" || status.job?.state === "inactive");
}

/** 错误信息只展示站内接口已过滤的文本。 */
class TaskError extends Error {
  /** 依据状态码区分撤权、版本冲突和临时不可用。 */
  constructor(readonly status: number, text: string) { super(text); }
}

/** 所有操作只发往同源任务入口，不使用 URL、缓存或持久化存储传递帧与口令。 */
async function send(command: CalibrationCommand, signal: AbortSignal, sessionId?: string): Promise<Response> {
  return fetch("/api/monitor/calibration", {
    method: "POST", redirect: "error", cache: "no-store", credentials: "same-origin", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json", ...(sessionId ? { "X-Preview-Session": sessionId } : {}) },
    body: JSON.stringify(command), signal,
  });
}

/** 普通命令限时完成，发布操作只等待持久受理。 */
async function request<T>(command: CalibrationCommand, signal: AbortSignal, sessionId?: string): Promise<T> {
  const response = await send(command, AbortSignal.any([signal, AbortSignal.timeout(6500)]), sessionId);
  const result: { data: T; error?: string } = await response.json();
  if (!response.ok) throw new TaskError(response.status, result.error || "无法完成标定操作");
  return result.data;
}

/** 每次订阅先收当前态，之后只接收任务变化或失效。空行仅续租，不向服务器发请求。 */
async function watch(
  command: Extract<CalibrationCommand, { op: "watch" }>, signal: AbortSignal, sessionId: string | undefined,
  update: (job: Job) => void,
): Promise<void> {
  const lease = new AbortController();
  /** 本机或代理失联后收回定格，禁止继续使用可能已失效的授权。 */
  function expire(): void { lease.abort(); }
  let timer = window.setTimeout(expire, 8000);
  try {
    const response = await send(command, AbortSignal.any([signal, lease.signal]), sessionId);
    if (!response.ok) throw new TaskError(response.status, (await response.json()).error || "标定订阅已断开。");
    if (!response.body) throw new Error("标定通知无响应");
    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let pending = "";
    while (!signal.aborted) {
      const { value, done } = await reader.read();
      if (done || signal.aborted || document.hidden) break;
      if ((pending += value).length > 16384) throw new Error("标定通知超限");
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        window.clearTimeout(timer);
        timer = window.setTimeout(expire, 40000);
        const line = pending.slice(0, end);
        pending = pending.slice(end + 1);
        if (!line) continue;
        const message = JSON.parse(line);
        if (message.error) throw new TaskError(message.status, message.error);
        const data = calibrationEventSchema.parse(message.data);
        if ("id" in data) {
          if (!("key" in command.source) || data.id !== command.source.key) throw new Error("发布编号不符");
          update(data);
          if (!running(data)) return;
        } else if (!("frameRef" in command.source)) throw new Error("订阅响应不符");
      }
    }
    throw new TaskError(503, "标定订阅已断开，请重新核实任务状态。");
  } finally {
    window.clearTimeout(timer);
    lease.abort();
  }
}

/** 同一代的前台页面共享会话取消信号，定格健康检查不更新实际定格游标。 */
export function useTask({ shop, task, sessionId }: TaskTarget): Access {
  const [status, setStatus] = useState<CalibrationStatus | null>(null);
  const [frame, setFrame] = useState<CalibrationFrame | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [offline, setOffline] = useState<Pick<CalibrationFrame, "base" | "frameRef"> | null>(null);
  const [conflict, setConflict] = useState(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(true);
  const generation = useRef<AbortController | null>(null);
  const pending = useRef(false);
  const key = useRef("");
  const invalidate = useCallback(/** 编辑或版本变化时此前的核准依据立即作废。 */ (): void => {
    setPreview(null);
    setError("");
    key.current = "";
  }, []);

  const clear = useCallback(/** 先停止交付。撤销登录时连任务元数据一起清空。 */ (all: boolean): void => {
    generation.current?.abort();
    pending.current = false;
    setFrame(null);
    setOffline(null);
    invalidate();
    setBusy(false);
    if (all) setStatus(null);
  }, [invalidate]);

  const fail = useCallback(/** 任务身份、版本与网络错误不能伪装成有效定格。 */ (cause: unknown, check: boolean): void => {
    const code = cause instanceof TaskError ? cause.status : 0;
    const revoked = [401, 403, 404, 410].includes(code);
    if (check || revoked || code === 409 || !code || code >= 500) clear(revoked);
    setConflict(code === 409);
    setError(cause instanceof TaskError ? cause.message : "未收到任务回执，请重新核实任务状态。");
  }, [clear]);

  const renew = useCallback(/** 初次进入、主动刷新及前台恢复都先核实任务，再取一张已遮挡帧。 */ (): void => {
    clear(false);
    if (document.hidden) return;
    const controller = new AbortController();
    const { signal } = controller;
    generation.current = controller;
    setBusy(true);
    setError("");
    setConflict(false);
    let current: CalibrationFrame | null = null;
    /** 恢复时读取一次快照，终态后重新核准草稿和机位，订阅期间不重复查询。 */
    async function open(): Promise<void> {
      try {
        const command = { op: "status", shop, task } as const;
        let result = await request<CalibrationStatus>(command, signal, sessionId);
        if (signal.aborted || document.hidden) return;
        setStatus(result);
        setBusy(false);
        if (result.job && running(result.job)) {
          await watch({ op: "watch", shop, task, source: { key: result.job.id } }, signal, sessionId,
            /** 已核实的公开阶段不泄露本机日志和其他机位状态。 */ (job): void => setStatus({ ...result, job }));
          if (signal.aborted || document.hidden) return;
          result = await request<CalibrationStatus>(command, signal, sessionId);
          if (signal.aborted || document.hidden) return;
          setStatus(result);
          if (running(result.job)) throw new TaskError(409, "发布任务已变化，请重新核实。");
        }
        if (reviewed(result)) return;
        current = await request<CalibrationFrame>({ op: "frame", shop, task }, signal, sessionId);
        if (signal.aborted || document.hidden) return;
        setFrame(current);
        await watch({ op: "watch", shop, task, source: { frameRef: current.frameRef } }, signal, sessionId,
          /** 定格通道只能收到有效性变更。 */ (): never => { throw new Error("定格响应不符"); });
      } catch (cause) {
        if (!signal.aborted) {
          fail(cause, true);
          // 仅保留同一授权期间的版本依据，供既有草稿续存。离线时禁止继续绘制或提交。
          if (current && cause instanceof TaskError && cause.status === 503)
            setOffline({ base: current.base, frameRef: current.frameRef });
        }
      }
    }
    void open();
  }, [clear, fail, shop, task, sessionId]);

  useEffect(/** 到期清除不依赖网络回包。 */ () => {
    if (!status) return;
    const timer = window.setTimeout(/** 结束本机交付，不解除维护或启动分析。 */ (): void => {
      clear(true);
      setError("标定任务已到期，请重新申请。");
    }, Math.max(0, status.expiresAt - Date.now()));
    return /** 任务身份切换后取消原截止事件。 */ (): void => window.clearTimeout(timer);
  }, [clear, status]);

  useEffect(/** 页面进入缓存、失去前台或切换登录账号时清除图像及表单。 */ () => {
    const account = typeof BroadcastChannel === "function" ? new BroadcastChannel("plaza-account") : null;
    /** 账号事件只用于收回权限，不能自行确认新身份。 */
    function revoke(): void { clear(true); setError("登录状态已变化，请重新进入标定任务。"); }
    /** 已有草稿需重新核实基础版本，不复用旧帧。 */
    function hide(): void { clear(false); }
    /** 回到前台或从浏览器历史恢复时重新核实任务。 */
    function visible(): void { if (document.hidden) hide(); else renew(); }
    /** 初次加载已有取帧请求，只有历史恢复时才需要重新取帧。 */
    function restore(event: PageTransitionEvent): void { if (event.persisted) visible(); }
    account?.addEventListener("message", revoke);
    document.addEventListener("visibilitychange", visible);
    window.addEventListener("pagehide", hide);
    window.addEventListener("pageshow", restore);
    const initial = window.setTimeout(renew, 0);
    return /** 组件卸载后不再访问本机服务。 */ (): void => {
      window.clearTimeout(initial);
      generation.current?.abort();
      account?.close();
      document.removeEventListener("visibilitychange", visible);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("pageshow", restore);
    };
  }, [clear, renew]);

  /** 所有写入绑定同一个定格、基础计划和草稿版本。操作失败不覆盖原草稿。 */
  async function execute(action: Action, drawing: Drawing, password?: string): Promise<boolean> {
    const resume = action === "save" && offline && status?.draft?.base === offline.base ? offline : null;
    const input = frame ?? resume;
    if (!status || !input || document.hidden || pending.current || running(status.job)) return false;
    if (resume) generation.current = new AbortController();
    const signal = generation.current?.signal;
    if (!signal || signal.aborted) return false;
    pending.current = true;
    setError("");
    setBusy(true);
    try {
      const basis = { shop, task, version: status.draft?.version ?? 0, base: input.base, frameRef: input.frameRef };
      if (action === "overlay") {
        // 导出前重新核对授权、机位与已保存版本。旁路几何不进入正式预检及发布命令。
        if (!frame || !status.canPublish || !frame.canPublish || status.maintenance || !status.draft) return false;
        const result = await request<{ version: string }>({ op: action, shop, task, version: status.draft.version }, signal, sessionId);
        if (signal.aborted || document.hidden) return false;
        if (result.version !== frame.version) throw new TaskError(409, "标定已变化，请重新定格后复核。");
        const latest = await request<CalibrationStatus>({ op: "status", shop, task }, signal, sessionId);
        if (signal.aborted || document.hidden) return false;
        if (!latest.canPublish || latest.maintenance || latest.channel !== status.channel)
          throw new TaskError(403, "此任务已失去旁路导出权限。");
        if (latest.draft?.version !== status.draft.version || latest.draft.base !== frame.base || running(latest.job))
          throw new TaskError(409, "草稿已更新，请重新定格后复核。");
      } else if (action === "validate") {
        invalidate();
        const report = await request<Preview>({ ...basis, op: action }, signal, sessionId);
        if (signal.aborted) return false;
        setPreview(report);
      } else if (action === "publish") {
        if (!preview || !password || !status.draft?.submitted || !status.canPublish) return false;
        key.current ||= crypto.randomUUID();
        const job = await request<Job>({ ...basis, op: action, currentPassword: password,
          digest: preview.digest, key: key.current }, signal, sessionId);
        if (signal.aborted) return false;
        setStatus({ ...status, job });
        renew();
      } else {
        if (!status.canEdit || (action === "submit" && !preview)) return false;
        const draft = await request<Draft>(action === "save" ? { ...basis, op: action, geometry: drawing.geometry, names: drawing.names } :
          { ...basis, op: action, digest: preview!.digest }, signal, sessionId);
        if (signal.aborted) return false;
        setStatus({ ...status, draft, job: null });
        if (action === "save") invalidate();
      }
      return true;
    } catch (cause) {
      if (!signal.aborted) fail(cause, false);
      return false;
    } finally {
      if (!signal.aborted) { pending.current = false; setBusy(false); }
    }
  }
  return { status, frame, preview, offlineBase: offline?.base, busy, error, conflict, renew, invalidate, execute };
}
