/** 商家将照片暂存到本店，保存门店资料时才应用顾客可见状态。 */
import { sameShopOrigin, shopEndpoint, shopIdentity } from "@/server/shops/http";
import { uploadShopImage } from "@/server/shops/photos";

export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return shopEndpoint(async () => {
    sameShopOrigin(request);
    const { owner } = shopIdentity(request);
    const photo = await uploadShopImage(owner, (await context.params).id, request);
    return Response.json({ photo }, { status: 201 });
  });
}
