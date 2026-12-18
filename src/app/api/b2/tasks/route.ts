/** 从真实内部反馈或明确标识的模拟材料创建回复任务。 */
import { b2Endpoint, b2Json, readB2Json } from "@/server/b2/http";
import { createB2Task } from "@/server/b2/repository";
import { sameShopOrigin, shopIdentity } from "@/server/shops/http";
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export function POST(request: Request): Promise<Response> {
  return b2Endpoint(async () => {
    sameShopOrigin(request);
    const { owner, account } = shopIdentity(request, "reviews.manage");
    return b2Json({ task: createB2Task(owner, await readB2Json(request), account?.shopIds) }, 201);
  });
}
