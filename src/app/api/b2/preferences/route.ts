/** 更新当前门店的回复语气和样例，兼容旧版偏好数据。 */
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { saveB2Preferences } from "@/server/b2/repository";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function PUT(request: Request): Promise<Response> {
  return b2Endpoint(async () => {
    sameShopOrigin(request);
    return b2Json({ preferences: saveB2Preferences(shopIdentity(request).owner, await readB2Json(request)) });
  });
}
