import { sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The browser SDK requires the domain-restricted browser AK. Never send server-service credentials. */
export function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    requireOwnedShop(shopIdentity(request, "store.manage", id).owner, id);
    return Response.json({ baiduBrowserAk: process.env.B1_BAIDU_MAP_AK?.trim() || null });
  });
}
