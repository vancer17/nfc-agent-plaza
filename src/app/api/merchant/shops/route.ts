/** 当前经营者的门店列表及登记入口。 */
import { scopedShops } from "@/server/merchant-context";
import { readShopJson, sameShopOrigin, shopEndpoint, shopIdentity, ShopError } from "@/server/shops/http";
import { createShop } from "@/server/shops/store";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 仅返回有权管理的门店配置。 */
export function GET(request: Request): Promise<Response> {
  return shopEndpoint(() => {
    sameShopOrigin(request);
    const context = shopIdentity(request, "store.manage");
    return Response.json({ shops: scopedShops(context) });
  });
}

/** 登记门店并生成本店默认点位。 */
export function POST(request: Request): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { owner, account } = shopIdentity(request, "store.manage");
    if (account?.role === "staff") throw new ShopError(403, "请联系管理员登记新门店。");
    const shop = createShop(owner, await readShopJson(request));
    return Response.json({ shop }, { status: 201 });
  });
}
