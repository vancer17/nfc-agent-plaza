/** B2 请求的大小、结构与安全错误响应；不向浏览器输出模型供应商详情。 */
import { ZodError } from "zod";
import { boundedBody, RequestError } from "@/server/request";

/** 所有私有任务响应禁止缓存，避免浏览器共享经营者数据。 */
export function b2Json(value: unknown, status = 200, headers?: HeadersInit): Response {
  const result = new Headers(headers);
  result.set("Cache-Control", "private, no-store");
  result.set("X-Content-Type-Options", "nosniff");
  result.append("Vary", "Cookie");
  return Response.json(value, { status, headers: result });
}

export async function b2Endpoint(run: () => Response | Promise<Response>): Promise<Response> {
  try { return await run(); }
  catch (error) {
    if (error instanceof RequestError) return b2Json({ error: error.message }, error.status);
    if (error instanceof ZodError) return b2Json({ error: "请检查评价内容、事实说明和任务版本。" }, 422);
    console.error("[B2] 任务操作失败", error instanceof Error ? error.name : "unknown");
    return b2Json({ error: "暂时未能完成操作，请稍后重试。" }, 500);
  }
}

/** 回复任务无需文件上传；限制单次 JSON 大小并拒绝损坏请求。 */
export async function readB2Json(request: Request): Promise<unknown> {
  const raw = await boundedBody(request, 64 * 1024);
  try { return JSON.parse(raw.toString("utf8")) as unknown; }
  catch { throw new RequestError(400, "请求内容格式有误，请重新操作。"); }
}
