/** B2 浏览器请求：统一错误信息，并在模型失败时带回已经持久保存的任务。 */
import type { B2Review, B2Task } from "@/domain/b2/schema";

/** 业务错误可携带服务器保留的最新任务，避免失败后丢失用户补充。 */
export class B2ApiError extends Error {
  constructor(message: string, readonly status: number, readonly task?: B2Task) { super(message); }
}

/** 所有接口均使用当前浏览器经营者身份，响应不进入浏览器缓存。 */
export async function b2Request<T>(url: string, init: RequestInit = {}): Promise<T> {
  const response = await fetch(url, {
    ...init, cache: "no-store", credentials: "same-origin",
    headers: init.body instanceof FormData ? init.headers : { "Content-Type": "application/json", ...init.headers },
  });
  const body = await response.json().catch(() => null) as { error?: string; task?: B2Task } | null;
  if (!response.ok) throw new B2ApiError(body?.error || "暂时未能完成操作，请稍后重试。", response.status, body?.task);
  if (!body) throw new B2ApiError("服务没有返回完整结果，请重新载入。", 502);
  return body as T;
}

/** 页面显示时间统一使用门店所在的中国时区，不受服务器时区影响。 */
export function b2Time(value: string | null, short = false): string {
  if (!value) return "时间未提供";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat("zh-CN", {
    timeZone: "Asia/Shanghai", month: "numeric", day: "numeric",
    ...(short ? {} : { hour: "2-digit", minute: "2-digit" }),
  }).format(date);
}

/** 仅有日期时保留原精度，缺少评价时间时明确标出回退的导入时间。 */
export function b2ReviewTime({ submitted, importedAt }: B2Review): string {
  if (submitted && /^\d{4}-\d\d-\d\d$/u.test(submitted)) return submitted + "（仅有日期）";
  if (!submitted && importedAt) return b2Time(importedAt) + " 导入";
  return b2Time(submitted);
}
