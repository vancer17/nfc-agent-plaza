/** 门店管理的评价平台绑定预览。仅允许门店经营者请求，不在解析时修改门店。 */
import { z } from "zod";
import { readShopJson, sameShopOrigin, shopEndpoint, ShopError, shopIdentity } from "@/server/shops/http";
import { resolveReviewTarget } from "@/server/shops/review-target";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 路由路径中的工作台门店标识。 */
type Context = { params: Promise<{ id: string }> };
const shareSchema = z.object({ text: z.string().trim().min(1).max(8192) }).strict();

/** 校验同源、登录和门店归属后，将单条分享文案解析为待核对的评价入口。 */
export function POST(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(/** 在门店接口统一的错误与缓存边界内解析。 */ async (): Promise<Response> => {
    sameShopOrigin(request);
    requireOwnedShop(shopIdentity(request).owner, (await context.params).id);
    const input = shareSchema.safeParse(await readShopJson(request));
    if (!input.success) throw new ShopError(422, "请粘贴一条门店分享链接或完整分享文案。");
    return Response.json({ target: await resolveReviewTarget(input.data.text, request.signal) });
  });
}
