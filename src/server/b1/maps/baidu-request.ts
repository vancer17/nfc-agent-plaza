/** 百度 Web 服务共用的进程内限速。仅记录下次可发请求的时间，不缓存密钥或门店信息。 */
import "server-only";
import { setTimeout as delay } from "node:timers/promises";
import { getJson } from "./providers";

// 控制在个人开发者每秒三次以内。等待过久时交由上层标为本次不可用。
const intervalMs = 350;
const maxWaitMs = 4500;
let nextStart = 0;

/** 等待期间响应取消。真正出站时由共用传输层再次核对授权并计量。 */
export async function getBaiduJson(url: URL, signal?: AbortSignal): Promise<Record<string, unknown>> {
  const deadline = performance.now() + maxWaitMs;
  while (nextStart > performance.now()) {
    if (nextStart > deadline) throw new Error("百度地图请求较多，请稍后重试");
    await delay(Math.ceil(nextStart - performance.now()), undefined, { signal });
  }
  signal?.throwIfAborted();
  nextStart = performance.now() + intervalMs;
  return getJson(url, signal);
}
