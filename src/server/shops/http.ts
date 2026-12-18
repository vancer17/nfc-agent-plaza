/** 统一经营上下文和门店管理 API 的错误响应。 */
import type { Permission } from "@/domain/account";
import { hasMerchantPermission, resolveMerchantContext, type MerchantContext } from "@/server/merchant-context";
import { ZodError } from "zod";
import { boundedBody, RequestError, sameOrigin } from "@/server/request";
export { RequestError as ShopError, sameOrigin as sameShopOrigin };

/** 先鉴别功能，再复核路由参数中的门店；越权门店与不存在的门店使用相同响应。 */
export function shopIdentity(request: Request, permission: Permission, shop?: string): MerchantContext {
  const context = resolveMerchantContext(request);
  if (!hasMerchantPermission(context, permission)) throw new RequestError(403, "没有此功能的使用权限。");
  if (shop !== undefined && !hasMerchantPermission(context, permission, shop)) {
    throw new RequestError(404, "找不到可管理的门店。");
  }
  return context;
}

/** 保留业务状态码，不把店铺资料、凭据及内部查询细节写到日志。 */
export async function shopEndpoint(run: () => Response | Promise<Response>): Promise<Response> {
  try {
    const response = await run();
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.append("Vary", "Cookie");
    return response;
  } catch (error) {
    const known = error instanceof RequestError;
    const invalid = error instanceof ZodError;
    if (!known && !invalid) console.error("[门店] 服务端操作失败", error instanceof Error ? error.name : "unknown");
    return Response.json({ error: known ? error.message : invalid ? "请检查门店名称、配置字段及长度。" : "暂时未能完成操作，请稍后再试。" }, {
      status: known ? error.status : invalid ? 422 : 500,
      headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
    });
  }
}

/** 限制配置请求体并给出可读的格式错误。 */
export async function readShopJson(request: Request): Promise<unknown> {
  const data = await boundedBody(request, 1024 * 1024);
  try { return JSON.parse(data.toString("utf8")) as unknown; }
  catch { throw new RequestError(400, "配置内容格式有误。"); }
}
