/** 已启用门店的公开照片读取入口，无需经营者 Cookie。 */
import { shopEndpoint } from "@/server/shops/http";
import { readShopImage } from "@/server/shops/photos";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export function GET(request: Request, context: { params: Promise<{ id: string; photoId: string }> }) {
  return shopEndpoint(async () => {
    const { id, photoId } = await context.params;
    return readShopImage(id, photoId, request);
  });
}
export const HEAD = GET;
