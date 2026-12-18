/** 只向当前门店经营者返回对应会话主动提交的现场照片。 */
import { readFieldPhoto } from "@/server/b1/field-photo";
import { shopEndpoint, shopIdentity } from "@/server/shops/http";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function GET(request: Request, context: {params: Promise<{id: string}>}) {
  return shopEndpoint(async () => {
    const {id: shop} = await context.params;
    const { owner } = shopIdentity(request, "diagnosis.view", shop);
    const params = new URL(request.url).searchParams;
    return readFieldPhoto({owner, shop, sessionId: params.get("sessionId") || ""}, params.get("photoId") || "");
  });
}
