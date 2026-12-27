/** 经营者根据本店资料和一张可选图片获取项目与维度候选，确认后仍由门店保存流程统一落库。 */
import { sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { requireOwnedShop } from "@/server/shops/store";
import { suggestCatalog } from "@/server/vision/analyze";
import { readStoreInput } from "@/server/vision/input";
import { withVisionLimit } from "@/server/vision/limit";

export const runtime = "nodejs";

export function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    const { owner } = shopIdentity(request);
    requireOwnedShop(owner, id);
    return withVisionLimit("store", id, async () => {
      const { profile, image } = await readStoreInput(request, owner, id);
      return Response.json(await suggestCatalog(profile, image, request.signal));
    });
  });
}
