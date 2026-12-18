/** 商家将照片暂存到本店，保存门店资料时才应用顾客可见状态。 */
import { sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { uploadShopImage } from "@/server/shops/photos";

export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { id } = await context.params;
    const { owner } = shopIdentity(request, "store.manage", id);
    const photo = await uploadShopImage(owner, id, request);
    return Response.json({ photo }, { status: 201 });
  });
}
