/** B1 内部接口的执行服务身份校验。与普通浏览器登录及逐轮工具授权分离。 */
import { timingSafeEqual } from "node:crypto";
import { getServerRuntimeConfig } from "@/config/runtime";
import { ShopError } from "@/server/shops/http";

/** 任何内部执行请求都须先校验专用密钥并排除浏览器来源。 */
export function requireWorker(request: Request): void {
  const token = getServerRuntimeConfig().b1.workerToken;
  const received = Buffer.from(request.headers.get("authorization") ?? "");
  const required = Buffer.from("Bearer " + token);
  if (!token || request.headers.has("origin") || request.headers.has("cookie") ||
      received.length !== required.length || !timingSafeEqual(received, required)) {
    throw new ShopError(403, "执行服务身份无效。");
  }
}
