/** 经营侧栏角标只返回当前经营范围内待确认的回复数量。 */
import { countReadyReplies } from "@/server/b2/summary";
import { b2Endpoint, b2Json } from "@/server/b2/http";
import { sameShopOrigin, ShopError, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 与工作台一致地拒绝重复筛选参数，禁止缓存不同经营者的角标。 */
export function GET(request: Request): Promise<Response> {
  return b2Endpoint(/** 按会话核对经营者，返回无任务正文的最小投影。 */ () => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    const params = new URL(request.url).searchParams;
    const shops = params.getAll("shop");
    const scopes = params.getAll("scope");
    if (shops.length > 1 || scopes.length > 1) throw new ShopError(400, "请检查门店范围。");
    const count = countReadyReplies(owner, { shop: shops[0], scope: scopes[0] }, request.headers);
    return b2Json({ count });
  });
}
