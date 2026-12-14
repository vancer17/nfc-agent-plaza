/** 当前经营者的门店列表及登记入口。 */
import { readShopJson, sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { createShop, listOwnedShops } from "@/server/shops/store";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 各设备从统一经营上下文读取同一批 Demo 门店。 */
export function GET(request: Request): Promise<Response> {
  return shopEndpoint(() => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    return Response.json({ shops: listOwnedShops(owner) });
  });
}

/** 登记门店并生成本店默认点位。 */
export function POST(request: Request): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    const shop = createShop(owner, await readShopJson(request));
    return Response.json({ shop }, { status: 201 });
  });
}
