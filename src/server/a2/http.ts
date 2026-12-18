/** 共用内容 API 的请求边界：经营内容使用稳定范围，顾客只保留匿名临时会话。 */
import { RequestError as A2Error } from "@/server/request";
import { hasMerchantPermission, resolveMerchantContext } from "@/server/merchant-context";
import { legacyContentOwner } from "@/server/account/legacy";
import { ownsShopCard, requireOwnedShop } from "@/server/shops/store";
import { resolveAnonymousSession } from "@/server/anonymous-session";
import { contentAssetUrls, type ContentScope } from "@/domain/a2/content-scope";
import { withLibrary } from "./library";
export { RequestError as A2Error, sameOrigin, boundedBody } from "@/server/request";

/** 请求只能选择两种入口，不能自行指定拥有者。经营授权统一经过商家上下文接口。 */
export function requestedContentScope(request: Request): ContentScope {
  const values = new URL(request.url).searchParams.getAll("contentScope");
  if (values.length > 1 || (values[0] !== undefined && values[0] !== "merchant" && values[0] !== "customer"))
    throw new A2Error(400, "内容入口范围无效，请从当前页面重新打开。");
  return values[0] === "merchant" ? "merchant" : "customer";
}

/** 作品归属和经营主体在旧安装上可能不同。匿名会话没有经营范围。 */
interface ContentIdentity {
  owner: string;
  merchantOwner?: string;
  cookie?: string;
}

/** 校验查询参数及新建、复制作品请求体内的经营点位，顾客继续使用公开入口。 */
export function checkContentEntry(access: ContentIdentity, input: unknown): void {
  if (!access.merchantOwner || !input || typeof input !== "object") return;
  if ("cardId" in input && typeof input.cardId === "string" && !ownsShopCard(access.merchantOwner, input.cardId)) {
    throw new A2Error(404, "找不到可使用的创作点位。");
  }
  if ("shopId" in input && typeof input.shopId === "string") requireOwnedShop(access.merchantOwner, input.shopId);
}

/** 既有演示内容的归属键仅是兼容配置，不是可由浏览器提交的身份。 */
export function identity(request: Request, create = false): ContentIdentity {
  if (requestedContentScope(request) === "merchant") {
    const merchant = resolveMerchantContext(request);
    if (!hasMerchantPermission(merchant, "content.manage")) throw new A2Error(403, "没有经营内容的使用权限。");
    if (!merchant.account) return { owner: legacyContentOwner() };
    const access = { owner: merchant.account.contentOwner, merchantOwner: merchant.owner };
    const query = new URL(request.url).searchParams;
    checkContentEntry(access, { cardId: query.get("cardId"), shopId: query.get("shopId") });
    return access;
  }
  return withLibrary(db => resolveAnonymousSession(db, request, {
    cookieName: "a2_device", path: "/api/a2", create,
  }));
}

/** 返回给编辑器的素材 URL 必须与本次资料范围一致，视频标签和下载也能继续访问。 */
export function contentJson(request: Request, value: unknown, init?: ResponseInit): Response {
  const scope = requestedContentScope(request);
  return Response.json(scope === "merchant" ? contentAssetUrls(value, scope) : value, init);
}

/** 统一禁止缓存内容；只返回可对用户展示的错误。 */
export async function endpoint(run: () => Promise<Response> | Response): Promise<Response> {
  try {
    const response = await run();
    response.headers.set("Cache-Control", "private, no-store");
    response.headers.set("X-Content-Type-Options", "nosniff");
    response.headers.append("Vary", "Cookie");
    return response;
  } catch (error) {
    if (!(error instanceof A2Error)) console.error("[A2] 内容操作失败", error);
    return Response.json({ error: error instanceof A2Error ? error.message : "操作暂时未完成，请稍后重试。" }, {
      status: error instanceof A2Error ? error.status : 500,
      headers: { "Cache-Control": "private, no-store", Vary: "Cookie" },
    });
  }
}
