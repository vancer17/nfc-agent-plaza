import { getServerRuntimeConfig } from "@/config/runtime";
import { sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** The browser SDK requires the domain-restricted browser AK. Never send server-service credentials. */
export function GET(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    requireOwnedShop(shopIdentity(request).owner, (await context.params).id);
    return Response.json({ baiduBrowserAk: getServerRuntimeConfig().maps.baiduBrowserAk });
  });
}
