/** 顾客单图识别，凭开放的 A1 入口读取项目名称。照片不入相册、草稿或访问记录。 */
import { isShopAppOpen } from "@/domain/shops";
import { sameShopOrigin, shopEndpoint, ShopError } from "@/server/shops/http";
import { getShopByCard } from "@/server/shops/store";
import { recognizeExperience } from "@/server/vision/analyze";
import { readExperienceInput } from "@/server/vision/input";
import { withVisionLimit } from "@/server/vision/limit";

export const runtime = "nodejs";

export function POST(request: Request, context: { params: Promise<{ cardId: string }> }): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { cardId } = await context.params;
    const shop = /^[A-Z0-9]{6}$/u.test(cardId) && getShopByCard(cardId);
    if (!shop || !isShopAppOpen(shop, "a1")) throw new ShopError(404, "门店暂未开放评价。");
    return withVisionLimit("experience", shop.merchant.id, async () => {
      const image = await readExperienceInput(request);
      return Response.json(await recognizeExperience(shop.items, image, request.signal));
    });
  });
}
