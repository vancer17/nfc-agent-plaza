/** 店铺经营者查看已暂存和已保存图片的私有入口。 */
import { shopEndpoint, shopIdentity } from "@/server/shops/http";
import { readShopImage } from "@/server/shops/photos";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export async function GET(request: Request, context: { params: Promise<{ id: string; photoId: string }> }) {
  return shopEndpoint(async () => {
    const { id, photoId } = await context.params;
    return readShopImage(id, photoId, request, shopIdentity(request, "store.manage", id).owner);
  });
}
export const HEAD = GET;
