/** 互联页的本机通信与统一时区展示。请求正文和结果仅保留在当前页面内存。 */
import type { z } from "zod";
import { reason, type Command } from "@/domain/federation";
import { signedOut } from "@/components/account/client";

/** 业务错误仅携带经过工作台筛选的公开信息。 */
export class LinkError extends Error {
  /** 保留状态码以识别关闭、撤权和可重试错误。 */
  constructor(readonly status: number, message: string) { super(message); }
}

/** 将不可预期的网络故障转为可公开显示的提示。 */
export function message(error: unknown): string {
  return error instanceof LinkError ? error.message : reason("unavailable");
}

/** 短请求结果，同时返回服务器授时和本会话截止时间。 */
interface Reply<T> {
  data: T;
  serverTime: number;
  expiresAt: number;
}

/** 每次只向本站发送白名单操作，禁止重定向、缓存和跨站传递。 */
export async function send<T>(action: Command, schema: z.ZodType<T>, signal?: AbortSignal): Promise<Reply<T>> {
  const timeout = AbortSignal.timeout(action.op === "list" ? 3000 : action.op === "summary" ? 5500 : 15000);
  const response = await fetch("/api/federation", {
    method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin",
    cache: "no-store", redirect: "error", referrerPolicy: "no-referrer", body: JSON.stringify(action),
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (response.status === 401 && !signal?.aborted) signedOut();
  const body = await response.json();
  if (!response.ok) throw new LinkError(response.status, typeof body.error === "string" ? body.error : reason("unavailable"));
  if (!Number.isSafeInteger(body.serverTime) || !Number.isSafeInteger(body.expiresAt))
    throw new LinkError(502, reason("unavailable"));
  return { data: schema.parse(body.data), serverTime: body.serverTime, expiresAt: body.expiresAt };
}

/** 服务与授权均按北京时间展示，跨日窗口始终标明两端日期。 */
export function localTime(ms: number, seconds = false): string {
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: seconds ? "2-digit" : undefined, hour12: false,
  }).format(ms);
}
