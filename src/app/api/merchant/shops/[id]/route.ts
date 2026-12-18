/** 门店完整编辑配置的读取、原子保存和启停入口。 */
import { readShopJson, sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop, saveShop } from "@/server/shops/store";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

/** 仅经营者可读取私有草稿、停用的事实和仅后台可见的图片。 */
export function GET(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(async () => {
    const { id } = await context.params;
    const { owner } = shopIdentity(request, "store.manage", id);
    return Response.json({ shop: requireOwnedShop(owner, id) });
  });
}

/** 按配置版本处理编辑、启用、暂停及重新启用。 */
export function PUT(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    const shop = saveShop(shopIdentity(request, "store.manage", id).owner, id, await readShopJson(request));
    return Response.json({ shop });
  });
}
