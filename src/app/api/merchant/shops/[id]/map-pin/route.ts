/** 单店地图入口的候选搜索、确认与并发校验。保持门店原有配置的权限边界。 */
import { z } from "zod";
import { shopMapPinSchema } from "@/domain/shop-map";
import { mapAreaSchema, mapReverseSchema, resolveMapArea } from "@/server/shops/map-area";
import { baiduConversionSchema, convertBaiduCoordinate } from "@/server/shops/baidu-coordinate";
import { searchMapPin, pinSearchSchema } from "@/server/shops/map-candidates";
import { reverseSearchArea } from "@/server/shops/map-search-region";
import { ShopError, readShopJson, sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop, saveShop } from "@/server/shops/store";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
type Context = { params: Promise<{ id: string }> };
const lookupSchema = z.union([pinSearchSchema, baiduConversionSchema, mapReverseSchema, mapAreaSchema]);

export function POST(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    requireOwnedShop(shopIdentity(request).owner, (await context.params).id);
    const input = lookupSchema.parse(await readShopJson(request));
    if (input.mode === "area") return Response.json(resolveMapArea(input));
    if (input.mode === "convert") return Response.json(await convertBaiduCoordinate(input, request.signal));
    if (input.mode === "reverse") {
      return Response.json({ area: await reverseSearchArea(input.point, request.signal) });
    }
    return Response.json(await searchMapPin(input, request.signal));
  });
}

export function PATCH(request: Request, context: Context): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const owner = shopIdentity(request).owner,
      { id } = await context.params;
    const { version, mapPin } = z
      .object({ version: z.number().int().positive(), mapPin: shopMapPinSchema.nullable() })
      .strict()
      .parse(await readShopJson(request));
    const shop = requireOwnedShop(owner, id);
    if (shop.version !== version) throw new ShopError(409, "门店资料已更新，请重新载入后再保存。");
    const saved = saveShop(owner, id, { ...shop, merchant: { ...shop.merchant, mapPin } });
    return Response.json({ shop: saved });
  });
}
