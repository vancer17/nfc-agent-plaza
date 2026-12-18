/** 当前经营者的 B2 反馈队列、任务和门店回复设置。 */
import { b2Endpoint, b2Json } from "@/server/b2/http";
import { getB2Workspace } from "@/server/b2/repository";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request): Promise<Response> {
  return b2Endpoint(() => {
    sameShopOrigin(request);
    const { owner, account } = shopIdentity(request, "reviews.manage");
    return b2Json(getB2Workspace(owner, new URL(request.url).searchParams.get("shop"), account?.shopIds));
  });
}
