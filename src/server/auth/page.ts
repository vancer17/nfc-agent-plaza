/** 页面保留登录后的返回位置。API 独立校验同一会话，任何路径或查询参数都不能提供身份。 */
import "server-only";
import { redirect } from "next/navigation";
import { resolveMerchantContext } from "../merchant-context";
import { RequestError } from "../request";

export function requireWorkspace(headers: Headers, path: string, query?: object) {
  try {
    return resolveMerchantContext(headers);
  } catch (error) {
    if (!(error instanceof RequestError) || error.status !== 401) throw error;
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(query ?? {})) {
      if (typeof value === "string") params.set(key, value);
    }
    const next = params.size ? path + "?" + params : path;
    redirect("/login?" + new URLSearchParams({ next }));
  }
}
